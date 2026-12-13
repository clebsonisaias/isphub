import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { primeiroNome } from "../lib/osStatusParceiro.js";
import { AtendaiIndisponivel, chamar, credencialDoProvedor } from "./atendaiService.js";
import { telefoneDaOs } from "./clienteAtendaiService.js";

/**
 * Avisos de andamento para o AtendAI do provedor.
 *
 * Sem isto, o bot so sabe que o tecnico saiu se perguntar (`GET /os/{id}`). Com
 * isto, o ISPhub conta: tecnico a caminho, atendimento iniciado, OS concluida ou
 * cancelada, visita marcada/remarcada/desmarcada por fora do AtendAI. O aviso e
 * CONTEXTO para a conversa, nao pedido de mensagem: o "tecnico a caminho" ja sai
 * para o cliente por `avisarClienteACaminho`, e o AtendAI nao deve repetir.
 *
 * Como funciona: a cada minuto o job enfileira em `AvisoParceiro` os eventos
 * recentes que ja ficam gravados (`OsEvento`, `AgendamentoEvento`) e manda os
 * pendentes para `POST /api/externo/v1/isphub/evento` do AtendAI.
 */

/** So olha eventos desta janela: cobre reinicio do servidor sem despejar o historico. */
export const JANELA_EVENTOS_MS = 30 * 60_000;
/** Aviso que nao saiu em 6 h perdeu o sentido ("tecnico a caminho" de manha, a tarde). */
export const VALIDADE_MS = 6 * 3_600_000;
export const MAX_TENTATIVAS = 5;
export const MAX_POR_RODADA = 50;

export type TipoAviso =
  | "tecnico_a_caminho"
  | "atendimento_iniciado"
  | "os_concluida"
  | "os_cancelada"
  | "visita_marcada"
  | "visita_remarcada"
  | "visita_desmarcada";

const POR_STATUS: Record<string, TipoAviso> = {
  em_deslocamento: "tecnico_a_caminho",
  em_execucao: "atendimento_iniciado",
  concluida: "os_concluida",
  cancelada: "os_cancelada",
};

const POR_AGENDA: Record<string, TipoAviso> = {
  marcado: "visita_marcada",
  remarcado: "visita_remarcada",
  desmarcado: "visita_desmarcada",
};

/**
 * Origens que SAO o AtendAI: avisar de volta o que ele mesmo acabou de fazer so
 * gera eco. `cliente` fica de fora da lista porque o cliente tambem remarca pelo
 * link de confirmacao, que nao passa pelo AtendAI.
 */
const ORIGENS_DO_ATENDAI = new Set(["atendai_ia", "atendai_humano"]);

/** Qual aviso uma mudanca de status de OS vira (ou null, se nao interessa). */
export function avisoDeStatus(statusPara: string | null | undefined): TipoAviso | null {
  return statusPara ? (POR_STATUS[statusPara] ?? null) : null;
}

/** Qual aviso um evento da agenda vira (ou null). */
export function avisoDeAgenda(tipo: string, origem: string): TipoAviso | null {
  if (ORIGENS_DO_ATENDAI.has(origem)) return null;
  return POR_AGENDA[tipo] ?? null;
}

const dia = (d: Date | null | undefined) => (d ? d.toISOString().slice(0, 10) : null);

/**
 * Como a falha de envio conta. `parar`: o problema e do AtendAI inteiro (fora do
 * ar, chave errada, sem a rota nova) e nao adianta tentar os outros avisos agora,
 * nem gastar tentativa. `contar`: o AtendAI recusou ESTE aviso.
 */
export function classificarFalha(e: unknown): "parar" | "contar" {
  if (e instanceof AtendaiIndisponivel) {
    if (e.status >= 500 || [401, 403, 404, 429].includes(e.status)) return "parar";
    return "contar";
  }
  return "parar";
}

export interface RodadaAvisos {
  enfileirados: number;
  enviados: number;
  falhas: number;
  erro: string | null;
}

let rodando = false;

/** Uma rodada do job. ponytail: um processo so (flag em memoria), igual a oferta de agenda. */
export async function rodarAvisos(agora = new Date()): Promise<RodadaAvisos> {
  const r: RodadaAvisos = { enfileirados: 0, enviados: 0, falhas: 0, erro: null };
  if (rodando) return r;
  rodando = true;
  try {
    const provs = await prisma.atendaiConfig.findMany({
      where: { avisosEventosAtivo: true, ativo: true },
      select: { provedorId: true },
    });
    if (provs.length === 0) return r;
    const ids = provs.map((p) => p.provedorId);
    r.enfileirados = await enfileirar(ids, new Date(agora.getTime() - JANELA_EVENTOS_MS));
    for (const provedorId of ids) {
      const s = await enviarPendentes(provedorId, agora);
      r.enviados += s.enviados;
      r.falhas += s.falhas;
      if (s.erro) r.erro = s.erro;
    }
    return r;
  } catch (e) {
    return { ...r, erro: e instanceof Error ? e.message : String(e) };
  } finally {
    rodando = false;
  }
}

async function enfileirar(provedorIds: string[], desde: Date): Promise<number> {
  const [osEventos, agEventos] = await Promise.all([
    prisma.osEvento.findMany({
      where: {
        tipo: "status",
        statusPara: { in: ["em_deslocamento", "em_execucao", "concluida", "cancelada"] },
        criadoEm: { gte: desde },
        ordemServico: { provedorId: { in: provedorIds } },
      },
      select: {
        id: true,
        statusPara: true,
        criadoEm: true,
        ordemServico: {
          select: {
            provedorId: true,
            sgpOsId: true,
            telefone: true,
            tecnicoSgpNome: true,
            tecnico: { select: { nome: true } },
          },
        },
      },
      take: 500,
    }),
    prisma.agendamentoEvento.findMany({
      where: {
        provedorId: { in: provedorIds },
        tipo: { in: Object.keys(POR_AGENDA) },
        origem: { notIn: [...ORIGENS_DO_ATENDAI] },
        criadoEm: { gte: desde },
      },
      take: 500,
    }),
  ]);

  const linhas: Prisma.AvisoParceiroCreateManyInput[] = [];
  for (const e of osEventos) {
    const evento = avisoDeStatus(e.statusPara);
    if (!evento) continue;
    const os = e.ordemServico;
    linhas.push({
      provedorId: os.provedorId,
      sgpOsId: os.sgpOsId,
      chave: `os:${e.id}`,
      evento,
      ocorridoEm: e.criadoEm,
      payload: {
        telefone: telefoneDaOs(os.telefone),
        tecnicoPrimeiroNome: primeiroNome(os.tecnico?.nome ?? os.tecnicoSgpNome),
      },
    });
  }

  // O telefone da OS da agenda: o evento so tem o sgpOsId.
  const telefones = new Map(
    (
      await prisma.ordemServico.findMany({
        where: { OR: agEventos.map((e) => ({ provedorId: e.provedorId, sgpOsId: e.sgpOsId })) },
        select: { provedorId: true, sgpOsId: true, telefone: true },
      })
    ).map((o) => [`${o.provedorId}|${o.sgpOsId}`, telefoneDaOs(o.telefone)]),
  );
  for (const e of agEventos) {
    const evento = avisoDeAgenda(e.tipo, e.origem);
    if (!evento) continue;
    linhas.push({
      provedorId: e.provedorId,
      sgpOsId: e.sgpOsId,
      chave: `ag:${e.id}`,
      evento,
      ocorridoEm: e.criadoEm,
      payload: {
        telefone: telefones.get(`${e.provedorId}|${e.sgpOsId}`) ?? null,
        dia: dia(e.dia),
        turno: e.turno,
        diaAnterior: dia(e.diaAnterior),
        turnoAnterior: e.turnoAnterior,
        origem: e.origem,
        protocolo: e.protocolo,
      },
    });
  }
  if (linhas.length === 0) return 0;
  const { count } = await prisma.avisoParceiro.createMany({ data: linhas, skipDuplicates: true });
  return count;
}

async function enviarPendentes(provedorId: string, agora: Date) {
  const s = { enviados: 0, falhas: 0, erro: null as string | null };
  const pendentes = await prisma.avisoParceiro.findMany({
    where: {
      provedorId,
      enviadoEm: null,
      tentativas: { lt: MAX_TENTATIVAS },
      ocorridoEm: { gte: new Date(agora.getTime() - VALIDADE_MS) },
    },
    orderBy: { ocorridoEm: "asc" },
    take: MAX_POR_RODADA,
  });
  if (pendentes.length === 0) return s;
  const cred = await credencialDoProvedor(provedorId);
  if (!cred) return s;

  for (const a of pendentes) {
    try {
      await chamar(cred, "POST", "/isphub/evento", {
        id: a.id,
        evento: a.evento,
        sgpOsId: a.sgpOsId,
        ocorridoEm: a.ocorridoEm.toISOString(),
        ...(a.payload as Record<string, unknown>),
      });
      await prisma.avisoParceiro.update({ where: { id: a.id }, data: { enviadoEm: new Date(), ultimoErro: null } });
      s.enviados++;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (classificarFalha(e) === "parar") {
        await prisma.avisoParceiro.update({ where: { id: a.id }, data: { ultimoErro: msg } });
        s.erro = msg;
        break;
      }
      await prisma.avisoParceiro.update({
        where: { id: a.id },
        data: { tentativas: { increment: 1 }, ultimoErro: msg },
      });
      s.falhas++;
    }
  }
  return s;
}
