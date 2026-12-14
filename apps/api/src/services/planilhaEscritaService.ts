import { ORIGEM_PLANILHA, linhaAtiva, type LinhaPlanilha, type TurnoAgenda } from "@isphub/shared";
import { env } from "../config/env.js";
import { prisma } from "../lib/prisma.js";
import * as agenda from "./agendaService.js";
import { ultimaLeituraPlanilha } from "./planilhaSyncService.js";

/**
 * ISPhub -> planilha. TEMPORARIO: so existe enquanto as atendentes ainda olham
 * a planilha do Drive. Para remover: apague este arquivo, a rota
 * `GET /api/planilha/pendencias` e a funcao `escreverNaPlanilha` do Apps Script.
 * Para so desligar: `PLANILHA_ESCRITA=off` aqui, ou `ESCREVER_NA_PLANILHA=nao`
 * nas propriedades do Apps Script.
 *
 * Quem escreve e o Apps Script (a conta Google dele ja edita a planilha; o
 * ISPhub nao tem acesso de escrita ao Drive). O ISPhub so diz O QUE falta,
 * comparando a agenda com o ultimo .xlsx que recebeu. Nao ha fila nem "ja
 * escrevi": a lista e recalculada a cada pedido e esvazia sozinha quando a
 * planilha passa a refletir a agenda — por isso nao duplica nem se perde se uma
 * escrita falhar.
 *
 * Sem laco: so vai para a planilha o que NAO veio dela (origem != planilha); a
 * linha escrita bate com a marcacao, e o robo de leitura le "nada a fazer".
 */

export type AcaoPlanilha = "marcar" | "remarcar" | "desmarcar";

export interface PendenciaPlanilha {
  acao: AcaoPlanilha;
  os: string;
  aba: "instalacao" | "reparo";
  /** marcar/remarcar: a data nova. desmarcar: a data da visita desmarcada. */
  dia: string;
  turno: TurnoAgenda;
  /** remarcar: o que a planilha tem hoje. */
  diaAnterior?: string | null;
  turnoAnterior?: TurnoAgenda | null;
  /** Colunas da linha nova (so em "marcar"). */
  registro?: string;
  atendente?: string | null;
  cliente?: string | null;
  telefone?: string | null;
  bairro?: string | null;
  endereco?: string | null;
  observacao?: string | null;
}

/** O que a agenda tem, ja com os dados da OS que viram colunas da planilha. */
export interface MarcacaoParaPlanilha {
  os: string;
  dia: string;
  turno: TurnoAgenda;
  status: string;
  origem: string;
  fila: string;
  marcadoPor: string | null;
  criadoEm: Date;
  /** "instalacao" quando o tipo/categoria da OS fala em instalacao; senao reparo. */
  aba: "instalacao" | "reparo";
  cliente: string | null;
  telefone: string | null;
  bairro: string | null;
  endereco: string | null;
}

/** "planilha" fica de fora: e o que veio de la. Os outros viram texto legivel. */
const NOME_ORIGEM: Record<string, string> = {
  isphub: "painel",
  atendai_humano: "AtendAI",
  atendai_ia: "AtendAI (IA)",
  cliente: "cliente",
  sgp: "SGP",
  parceiro: "API de parceiro",
};
export const nomeOrigem = (o: string) => NOME_ORIGEM[o] ?? o;

/**
 * A decisao, pura. `linhas` sao as consolidadas (uma por OS, a ativa vence).
 *  - marcado fora da planilha, de hoje em diante: sem linha ativa -> marcar;
 *    linha ativa em outra data/turno -> remarcar; igual -> nada.
 *  - cancelado (por qualquer um) com linha ativa na MESMA data/turno -> desmarcar.
 *    Se foi o robo que cancelou, a linha ja esta "Cancelada" e nao entra.
 *  - retirada nao tem aba na planilha: fica de fora.
 */
export function pendenciasDaPlanilha(
  linhas: LinhaPlanilha[],
  marcacoes: MarcacaoParaPlanilha[],
  hoje: string,
): PendenciaPlanilha[] {
  const ativaDe = new Map<string, LinhaPlanilha>();
  for (const l of linhas) if (l.os && linhaAtiva(l)) ativaDe.set(l.os, l);

  const saida: PendenciaPlanilha[] = [];
  for (const m of marcacoes) {
    if (m.fila === "retirada") continue;
    const linha = ativaDe.get(m.os);
    const igual = !!linha && linha.dia === m.dia && linha.turno === m.turno;

    if (m.status === "cancelado") {
      if (igual) saida.push({ acao: "desmarcar", os: m.os, aba: linha!.aba, dia: m.dia, turno: m.turno });
      continue;
    }
    if (m.status !== "marcado" || m.origem === ORIGEM_PLANILHA || m.dia < hoje || igual) continue;

    const quem = m.marcadoPor && m.marcadoPor !== "IA" ? m.marcadoPor : null;
    const observacao = `Marcado no ISPhub (${nomeOrigem(m.origem)}${quem ? ` por ${quem}` : ""})`;
    if (linha) {
      saida.push({
        acao: "remarcar", os: m.os, aba: linha.aba, dia: m.dia, turno: m.turno,
        diaAnterior: linha.dia, turnoAnterior: linha.turno,
        observacao: `Remarcado no ISPhub (${nomeOrigem(m.origem)}${quem ? ` por ${quem}` : ""})`,
      });
    } else {
      saida.push({
        acao: "marcar", os: m.os, aba: m.aba, dia: m.dia, turno: m.turno,
        registro: agenda.diaBrDe(m.criadoEm),
        atendente: quem ?? nomeOrigem(m.origem),
        cliente: m.cliente, telefone: m.telefone, bairro: m.bairro, endereco: m.endereco,
        observacao,
      });
    }
  }
  return saida;
}

export const escritaLigada = () => !/^(off|0|nao|não|false)$/i.test((env.PLANILHA_ESCRITA ?? "").trim());

/** Cancelamento mais velho que isto nao volta a mexer na planilha. */
const JANELA_CANCELADO_MS = 30 * 86_400_000;

export interface RespostaPendencias {
  ligada: boolean;
  /** true = o ISPhub ainda nao leu nenhuma planilha (reiniciou): mande o .xlsx antes. */
  precisaPlanilha: boolean;
  lidaEm: string | null;
  itens: PendenciaPlanilha[];
}

export async function pendenciasPlanilha(agora = new Date()): Promise<RespostaPendencias> {
  if (!escritaLigada()) return { ligada: false, precisaPlanilha: false, lidaEm: null, itens: [] };
  const leitura = ultimaLeituraPlanilha();
  if (!leitura) return { ligada: true, precisaPlanilha: true, lidaEm: null, itens: [] };

  const hoje = agenda.diaBrDe(agora);
  const rows = await prisma.agendamento.findMany({
    where: {
      provedorId: leitura.provedorId,
      OR: [
        { status: "marcado", origem: { not: ORIGEM_PLANILHA }, dia: { gte: agenda.dataDoDia(hoje) } },
        { status: "cancelado", atualizadoEm: { gte: new Date(agora.getTime() - JANELA_CANCELADO_MS) } },
      ],
    },
    select: {
      sgpOsId: true, dia: true, turno: true, status: true, origem: true, fila: true, marcadoPor: true, criadoEm: true,
      ordemServico: {
        select: {
          clienteNome: true, telefone: true, bairro: true, logradouro: true, numero: true, pop: true,
          tipoOs: { select: { descricao: true, categoria: { select: { nome: true } } } },
        },
      },
    },
    orderBy: [{ dia: "asc" }, { turno: "asc" }],
  });

  const marcacoes: MarcacaoParaPlanilha[] = rows.map((a) => {
    const os = a.ordemServico;
    const tipo = `${os?.tipoOs?.descricao ?? ""} ${os?.tipoOs?.categoria?.nome ?? ""}`;
    return {
      os: a.sgpOsId,
      dia: a.dia.toISOString().slice(0, 10),
      turno: a.turno as TurnoAgenda,
      status: a.status,
      origem: a.origem,
      fila: a.fila,
      marcadoPor: a.marcadoPor,
      criadoEm: a.criadoEm,
      aba: /instala/i.test(tipo.normalize("NFD").replace(/\p{Diacritic}/gu, "")) ? "instalacao" : "reparo",
      cliente: os?.clienteNome ?? null,
      telefone: os?.telefone ?? null,
      bairro: os?.bairro ?? os?.pop ?? null,
      endereco: [os?.logradouro, os?.numero].filter(Boolean).join(" ") || null,
    };
  });

  return {
    ligada: true,
    precisaPlanilha: false,
    lidaEm: leitura.quando.toISOString(),
    itens: pendenciasDaPlanilha(leitura.linhas, marcacoes, hoje),
  };
}

/**
 * AVISO NA HORA. O Apps Script, publicado como "app da web", diz a sua URL (e
 * um segredo) a cada pedido autenticado; o ISPhub guarda em memoria. Um tick a
 * cada 15 s recalcula as pendencias e, quando aparece coisa nova, chama a URL:
 * o script roda na hora em vez de esperar o acionador. Um tick (e nao um gancho
 * em cada `agendamento.update`) pega qualquer caminho que mexa na agenda.
 * Sem URL registrada (reiniciou, ou o script nao e app da web), so resta o
 * acionador do script — nada quebra.
 */
let webhook: { url: string; segredo: string } | null = null;
let ultimoAviso: { chave: string; em: number } | null = null;
let avisando = false;

/** Quanto tempo esperar antes de avisar de novo pela MESMA lista (o script pode ter falhado). */
const REAVISO_MS = 3 * 60_000;

export function registrarWebhook(url: string | undefined, segredo: string | undefined): void {
  if (!url || !segredo || segredo.length < 16) return;
  // So URL de app da web do Apps Script: quem pode registrar ja e o script autenticado,
  // mas isto impede que o servidor vire um "chame qualquer URL".
  if (!/^https:\/\/script\.google\.com\/(a\/[^/]+\/)?macros\/s\/[\w-]+\/exec$/.test(url)) return;
  if (webhook?.url !== url || webhook.segredo !== segredo) {
    webhook = { url, segredo };
    console.log("[planilha-escrita] app da web do Apps Script registrado");
  }
}

/** A lista de pendencias vira uma chave: mesma lista = mesmo aviso. */
export const chavePendencias = (itens: PendenciaPlanilha[]) =>
  itens.map((i) => `${i.acao}:${i.os}:${i.dia}:${i.turno}`).sort().join("|");

/** Decide se avisa. Pura, para teste. */
export function deveAvisar(chave: string, ultimo: { chave: string; em: number } | null, agora: number): boolean {
  if (!chave) return false;
  if (!ultimo || ultimo.chave !== chave) return true;
  return agora - ultimo.em >= REAVISO_MS;
}

export async function avisarSeTemPendencia(agora = new Date()): Promise<void> {
  if (!webhook || avisando) return;
  avisando = true;
  try {
    const r = await pendenciasPlanilha(agora);
    if (!r.ligada || r.precisaPlanilha) return;
    const chave = chavePendencias(r.itens);
    if (!deveAvisar(chave, ultimoAviso, agora.getTime())) return;
    ultimoAviso = { chave, em: agora.getTime() };
    const alvo = webhook;
    // Sem esperar: o script leva 20–40 s (converte o .xlsx) e responde por redirect.
    void fetch(alvo.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ segredo: alvo.segredo, pendencias: r.itens.length }),
      redirect: "manual",
      signal: AbortSignal.timeout(90_000),
    })
      .then((res) => console.log(`[planilha-escrita] aviso ao script: ${r.itens.length} pendência(s), HTTP ${res.status}`))
      .catch((e) => console.warn("[planilha-escrita] aviso ao script falhou:", e instanceof Error ? e.message : e));
  } catch (e) {
    console.warn("[planilha-escrita] tick falhou:", e instanceof Error ? e.message : e);
  } finally {
    avisando = false;
  }
}
