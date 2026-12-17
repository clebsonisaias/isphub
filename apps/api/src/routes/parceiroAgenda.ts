import { Router } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import { TURNOS_AGENDA, UserRole, type TurnoAgenda } from "@isphub/shared";
import { asyncHandler, HttpError } from "../middleware/errorHandler.js";
import { requireChaveParceiro } from "../middleware/chaveParceiro.js";
import { prisma } from "../lib/prisma.js";
import * as agenda from "../services/agendaService.js";
import { montarOsStatus } from "../lib/osStatusParceiro.js";
import { atribuirTecnico } from "../services/writebackService.js";
import { ultimaEstruturaPlanilha, ultimaRodadaPlanilha } from "../services/planilhaSyncService.js";

/**
 * A porta da AGENDA pra sistemas parceiros — hoje, o AtendAI do provedor.
 *
 * Existe pra fechar o ciclo que a planilha nunca fechou: quem fala com o
 * cliente e o atendimento, mas quem sabe o que cabe na rua e o ISPhub. Sem esta
 * rota, o horario continua sendo combinado num sistema e conferido em outro —
 * que e como se prometia um turno lotado.
 *
 * TRES diferencas em relacao a `/agenda` (a rota interna), e todas de proposito:
 *
 * 1. **O escopo vem da CHAVE, nunca do corpo.** `provedorId` e ignorado se
 *    vier: uma chave pertence a um provedor, e aceitar o id do corpo deixaria
 *    o AtendAI de um provedor marcar na OS de outro por um campo errado.
 * 2. **`/vagas` aqui e `proximas`** — so o que cabe. Quem esta do outro lado
 *    esta oferecendo ao cliente; devolver janela cheia junto seria devolver
 *    uma armadilha.
 * 3. **Rate limit proprio.** E rota publica autenticada por segredo estatico:
 *    sem teto, uma chave vazada vira ferramenta de forca bruta contra a agenda.
 */
export const parceiroAgendaRouter = Router();

/*
 * 120/min por IP. Generoso pro uso real (uma conversa marca uma vez) e apertado
 * pra quem estiver varrendo. Conta ANTES da autenticacao pra tambem limitar
 * tentativa de chave errada.
 */
parceiroAgendaRouter.use(
  rateLimit({ windowMs: 60_000, limit: 300, standardHeaders: true, legacyHeaders: false }),
);
parceiroAgendaRouter.use(requireChaveParceiro);

/**
 * `GET /vagas` — as proximas janelas que REALMENTE cabem.
 *
 * `regiao` e o bairro/cidade do cliente. Mandar melhora a resposta (o teto
 * regional entra na conta); nao mandar continua funcionando, so sem essa
 * protecao — o AtendAI nem sempre tem o endereco na mao no comeco da conversa.
 */
parceiroAgendaRouter.get(
  "/vagas",
  asyncHandler(async (req, res) => {
    const { regiao, quantas } = z
      .object({
        regiao: z.string().trim().min(1).optional(),
        quantas: z.coerce.number().int().min(1).max(30).default(6),
      })
      .parse(req.query);

    const [vagas, feriados] = await Promise.all([
      agenda.proximasVagasDoBanco({ regiao, quantas }),
      agenda.proximosFeriadosDoBanco(14),
    ]);

    res.json({
      vagas: vagas.map((v) => ({
        dia: v.dia,
        turno: v.turno,
        livres: v.livres,
        // A hora real do inicio, pra quem do outro lado precisa escrever
        // "das 8h ao meio-dia" sem reimplementar essa regra.
        inicioEm: agenda.inicioDoTurno(v.dia, v.turno).toISOString(),
      })),
      feriados,
    });
  }),
);

parceiroAgendaRouter.get(
  "/feriados",
  asyncHandler(async (req, res) => {
    const { dias } = z
      .object({ dias: z.coerce.number().int().min(0).max(60).default(14) })
      .parse(req.query);

    res.json({
      feriados: await agenda.proximosFeriadosDoBanco(dias),
    });
  }),
);

const marcarSchema = z.object({
  /** Id da OS no SGP — o que o AtendAI acabou de receber ao abrir o chamado. */
  sgpOsId: z.union([z.string().trim().min(1), z.number().int()]).transform(String),
  dia: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use AAAA-MM-DD"),
  turno: z.enum(TURNOS_AGENDA),
  regiao: z.string().trim().min(1).nullish(),
  /** "ia" quando o bot fechou sozinho, "humano" quando foi a atendente. */
  por: z.enum(["ia", "humano", "cliente"]).default("humano"),
  /** Nome de quem marcou, pra trilha. A planilha tinha a coluna "Atendente". */
  marcadoPor: z.string().trim().max(120).nullish(),
  observacao: z.string().trim().max(500).nullish(),
  ...contextoSchema(),
});

/**
 * O que a conversa do AtendAI sabe e o ISPhub nao: se a OS ja estava aberta, o protocolo que o
 * cliente tem na mao e o canal. Tudo opcional — parceiro antigo continua marcando igual.
 */
function contextoSchema() {
  return {
    osSituacao: z.enum(["ja_aberta", "aberta_agora"]).nullish(),
    protocolo: z.string().trim().max(60).nullish(),
    canal: z.string().trim().max(40).nullish(),
    conversaRef: z.string().trim().max(80).nullish(),
  };
}

/** Como a origem chega do outro lado vira a origem canonica daqui. */
const ORIGEM: Record<"ia" | "humano" | "cliente", string> = {
  ia: "atendai_ia",
  humano: "atendai_humano",
  cliente: "cliente",
};

/**
 * `POST /marcar` — marca a visita. 409 quando nao cabe.
 *
 * NAO exige que a OS ja exista no espelho: o AtendAI abre a OS no SGP e chama
 * aqui no mesmo segundo, e o sync so a traz ate ~3 min depois. Ver o comentario
 * do modelo `Agendamento` — e a razao de a chave ser o id do SGP.
 */
parceiroAgendaRouter.post(
  "/marcar",
  asyncHandler(async (req, res) => {
    const b = marcarSchema.parse(req.body);
    // OS que ainda nao chegou ao espelho: confere no SGP se existe e esta aberta
    // (a espelhada, o `marcar` confere). Visita e sempre de uma OS aberta.
    const espelhada = await prisma.ordemServico.findUnique({
      where: { provedorId_sgpOsId: { provedorId: req.provedorParceiroId!, sgpOsId: b.sgpOsId } },
      select: { id: true },
    });
    if (!espelhada) {
      const motivo = agenda.motivoSemVisita(null, await agenda.statusNoSgp(req.provedorParceiroId!, b.sgpOsId));
      if (motivo) throw new HttpError(422, `OS ${b.sgpOsId}: ${motivo}`);
    }
    const marcado = await agenda.marcar({
      provedorId: req.provedorParceiroId!,
      sgpOsId: b.sgpOsId,
      dia: b.dia,
      turno: b.turno,
      regiao: b.regiao,
      origem: ORIGEM[b.por],
      marcadoPor: b.marcadoPor ?? null,
      observacao: b.observacao ?? null,
      contexto: {
        // Sem a informacao do parceiro: OS ja espelhada existia antes desta marcacao.
        osSituacao: b.osSituacao ?? (espelhada ? "ja_aberta" : null),
        protocolo: b.protocolo ?? null,
        canal: b.canal ?? null,
        conversaRef: b.conversaRef ?? null,
      },
    });

    res.status(201).json({
      id: marcado.id,
      dia: b.dia,
      turno: b.turno,
      inicioEm: agenda.inicioDoTurno(b.dia, b.turno).toISOString(),
    });

    /*
     * Write-back DEPOIS da resposta: o AtendAI esta com o cliente na linha, e
     * a confirmacao dele nao pode esperar o SGP do provedor. `sgpConfirmadoEm`
     * conta essa historia no painel do supervisor.
     */
    void agenda.enviarAoSgp(marcado.id);
  }),
);

/**
 * `GET /marcacao/:sgpOsId` — o que esta marcado pra uma OS.
 *
 * E o que permite ao bot responder "sua visita e quinta de manha" sem precisar
 * ter guardado isso na conversa — a conversa acaba, a marcacao fica.
 */
parceiroAgendaRouter.get(
  "/marcacao/:sgpOsId",
  asyncHandler(async (req, res) => {
    const m = await prisma.agendamento.findUnique({
      where: { provedorId_sgpOsId: { provedorId: req.provedorParceiroId!, sgpOsId: req.params.sgpOsId } },
      select: {
        id: true,
        dia: true,
        turno: true,
        status: true,
        ordemRota: true,
        confirmadoEm: true,
        remarcacoesCliente: true,
      },
    });
    if (!m || m.status !== "marcado") return res.json(null);
    const dia = m.dia.toISOString().slice(0, 10);
    res.json({
      id: m.id,
      dia,
      turno: m.turno,
      inicioEm: agenda.inicioDoTurno(dia, m.turno).toISOString(),
      confirmada: m.confirmadoEm != null,
      remarcacoesCliente: m.remarcacoesCliente,
    });
  }),
);

/**
 * `GET /os/:sgpOsId` — andamento operacional de UMA OS (status, dia/turno,
 * primeiro nome do tecnico, posicao na rota).
 *
 * E o que responde "cade meu tecnico?": o SGP so sabe aberta/fechada. Busca
 * sempre pelo par (chave, sgpOsId) — nao existe listagem — e 404 tanto para OS
 * inexistente quanto de outro provedor, pra nao revelar que ela existe.
 * ponytail: sem ETA (o ISPhub nao calcula chegada); `inicioEm` e o inicio do turno.
 */
parceiroAgendaRouter.get(
  "/os/:sgpOsId",
  asyncHandler(async (req, res) => {
    const os = await prisma.ordemServico.findUnique({
      where: { provedorId_sgpOsId: { provedorId: req.provedorParceiroId!, sgpOsId: req.params.sgpOsId } },
      select: {
        status: true,
        tecnicoSgpNome: true,
        tecnico: { select: { nome: true } },
        agendamento: { select: { dia: true, turno: true, status: true, ordemRota: true } },
      },
    });
    if (!os) throw new HttpError(404, "OS nao encontrada");
    res.json(montarOsStatus(os, agenda.inicioDoTurno));
  }),
);

/**
 * `GET /visitas?dia=AAAA-MM-DD` — quem tem visita marcada num dia.
 *
 * Existe pro LEMBRETE: o AtendAI varre o dia seguinte e avisa cada cliente. É a
 * maior alavanca contra visita perdida, e depende de um dado que só a agenda
 * tem — quem, quando, e em que telefone.
 *
 * Só devolve quem tem telefone: sem ele não há lembrete a mandar, e listar a
 * visita mesmo assim faria o outro lado contar como "avisado" alguém que
 * ninguém avisou.
 */
parceiroAgendaRouter.get(
  "/visitas",
  asyncHandler(async (req, res) => {
    const { dia } = z
      .object({ dia: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use AAAA-MM-DD") })
      .parse(req.query);

    const linhas = await prisma.agendamento.findMany({
      where: {
        provedorId: req.provedorParceiroId!,
        dia: agenda.dataDoDia(dia),
        status: "marcado",
        // Cancelada no SGP não recebe lembrete: avisar de uma visita que não
        // vai acontecer é pior que não avisar nada.
        ordemServico: { status: { notIn: ["cancelada", "concluida"] } },
      },
      orderBy: [{ turno: "asc" }, { ordemRota: { sort: "asc", nulls: "last" } }],
      select: {
        sgpOsId: true,
        turno: true,
        ordemServico: { select: { clienteNome: true, telefone: true, bairro: true } },
      },
      take: 500,
    });

    res.json({
      dia,
      visitas: linhas
        .filter((l) => l.ordemServico?.telefone)
        .map((l) => ({
          sgpOsId: l.sgpOsId,
          turno: l.turno,
          cliente: l.ordemServico!.clienteNome,
          telefone: l.ordemServico!.telefone,
          bairro: l.ordemServico!.bairro,
        })),
    });
  }),
);

/**
 * `POST /marcacao/:sgpOsId/confirmar` — o cliente disse que estara em casa.
 *
 * Nao muda a agenda; muda o que o supervisor sabe ao montar a rota. Visita
 * confirmada e visita que provavelmente acontece, e a diferenca entre as duas
 * e o deslocamento perdido.
 */
parceiroAgendaRouter.post(
  "/marcacao/:sgpOsId/confirmar",
  asyncHandler(async (req, res) => {
    const m = await agenda.confirmarPeloCliente(req.provedorParceiroId!, req.params.sgpOsId);
    if (!m) throw new HttpError(404, "Nao ha visita marcada para esta OS");
    const dia = m.dia.toISOString().slice(0, 10);
    res.json({ dia, turno: m.turno, confirmadoEm: m.confirmadoEm });
  }),
);

/**
 * `POST /marcacao/:sgpOsId/remarcar` — o PROPRIO cliente remarcando.
 *
 * Rota separada de `/marcar` porque as regras sao outras: ha teto de vezes e
 * prazo ("ate a vespera"), e a remarcacao e contada. Usar `/marcar` com
 * `por: "cliente"` faria a atendente e o bot gastarem o teto do cliente — que
 * e o contrario do que o teto existe pra fazer.
 *
 * A recusa por limite vem com `motivo`, pra quem chama saber que a saida e
 * chamar um humano e nao oferecer outra data.
 */
parceiroAgendaRouter.post(
  "/marcacao/:sgpOsId/remarcar",
  asyncHandler(async (req, res) => {
    const b = z
      .object({
        dia: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use AAAA-MM-DD"),
        turno: z.enum(TURNOS_AGENDA),
        regiao: z.string().trim().min(1).nullish(),
      })
      .parse(req.body);
    try {
      const m = await agenda.remarcarPeloCliente({
        provedorId: req.provedorParceiroId!,
        sgpOsId: req.params.sgpOsId,
        dia: b.dia,
        turno: b.turno,
        regiao: b.regiao,
      });
      res.status(201).json({
        id: m.id,
        dia: b.dia,
        turno: b.turno,
        inicioEm: agenda.inicioDoTurno(b.dia, b.turno).toISOString(),
      });
      void agenda.enviarAoSgp(m.id);
    } catch (e) {
      if (e instanceof agenda.LimiteDoCliente) {
        res.status(409).json({ error: e.message, motivo: e.motivo });
        return;
      }
      throw e;
    }
  }),
);

/** `DELETE /marcacao/:sgpOsId` — desmarca. A vaga volta pra grade na hora. */
parceiroAgendaRouter.delete(
  "/marcacao/:sgpOsId",
  asyncHandler(async (req, res) => {
    const m = await prisma.agendamento.findUnique({
      where: { provedorId_sgpOsId: { provedorId: req.provedorParceiroId!, sgpOsId: req.params.sgpOsId } },
      select: { id: true, status: true },
    });
    if (!m) throw new HttpError(404, "Nao ha marcacao para esta OS");
    // Quem desmarcou vem na query (DELETE sem corpo); ausente = atendente do AtendAI.
    const q = z
      .object({ por: z.enum(["ia", "humano", "cliente"]).default("humano"), marcadoPor: z.string().trim().max(120).optional(), protocolo: z.string().trim().max(60).optional() })
      .parse(req.query);
    if (m.status === "marcado") {
      await agenda.cancelar(m.id, { origem: ORIGEM[q.por], autor: q.marcadoPor ?? null, contexto: { protocolo: q.protocolo ?? null } });
    }
    res.status(204).end();
    if (m.status === "marcado") void agenda.limparNoSgp(m.id);
  }),
);

const aberturaSchema = z.object({
  sgpOsId: z.union([z.string().trim().min(1), z.number().int()]).transform(String),
  por: z.enum(["ia", "humano", "cliente"]).default("humano"),
  autor: z.string().trim().max(120).nullish(),
  ...contextoSchema(),
});

/**
 * `POST /os/aberta` — o AtendAI avisa que acabou de abrir esta OS no SGP. So trilha: a OS chega
 * ao espelho pelo sync, e e isto que permite o Historico dizer "aberta pela IA, protocolo X".
 */
parceiroAgendaRouter.post(
  "/os/aberta",
  asyncHandler(async (req, res) => {
    const b = aberturaSchema.parse(req.body);
    await agenda.registrarAbertura({
      provedorId: req.provedorParceiroId!,
      sgpOsId: b.sgpOsId,
      origem: ORIGEM[b.por],
      autor: b.autor ?? null,
      contexto: { osSituacao: "aberta_agora", protocolo: b.protocolo ?? null, canal: b.canal ?? null, conversaRef: b.conversaRef ?? null },
    });
    res.status(201).json({ ok: true });
  }),
);

// ---------------------------------------------------------------------------
// Painel completo de agendamento para parceiros (AtendAI /agenda)
// ---------------------------------------------------------------------------

const DIA_PARAM = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use AAAA-MM-DD");

function classificarTipoOs(tipoDescricao?: string | null, categoriaNome?: string | null): "instalacao" | "reparo" | "outros" {
  const txt = `${categoriaNome ?? ""} ${tipoDescricao ?? ""}`
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase();
  if (/instal|ativa/.test(txt)) return "instalacao";
  if (/reparo|suporte|manut|sem conex|lenti|los|sinal|troca|reloc|mudan|infra|cabo/.test(txt)) return "reparo";
  return "outros";
}

function formatarParada(m: {
  id: string;
  sgpOsId: string;
  dia: Date;
  turno: string;
  ordemRota: number | null;
  regiao: string | null;
  fila: string;
  origem: string;
  marcadoPor: string | null;
  observacao: string | null;
  sgpConfirmadoEm: Date | null;
  confirmadoEm: Date | null;
  solicitouReagendamento: boolean;
  lembreteEnviadoEm: Date | null;
  remarcacoesCliente: number;
  ordemServico: {
    id: string;
    status: string;
    clienteNome: string | null;
    telefone: string | null;
    logradouro: string | null;
    numero: string | null;
    bairro: string | null;
    cidade: string | null;
    pop: string | null;
    conteudo: string | null;
    tecnico: { id: string; nome: string; nomeExibicao: string | null } | null;
    tipoOs: { descricao: string; categoria: { nome: string; cor: string | null } | null } | null;
  } | null;
}) {
  const dia = m.dia.toISOString().slice(0, 10);
  const os = m.ordemServico;
  const tipoOs = os?.tipoOs?.descricao ?? null;
  const categoria = os?.tipoOs?.categoria?.nome ?? null;
  return {
    id: m.id,
    sgpOsId: m.sgpOsId,
    dia,
    turno: m.turno as TurnoAgenda,
    inicioEm: agenda.inicioDoTurno(dia, m.turno as TurnoAgenda).toISOString(),
    ordemRota: m.ordemRota,
    regiao: m.regiao,
    fila: m.fila,
    origem: m.origem,
    marcadoPor: m.marcadoPor,
    observacao: m.observacao,
    sgpConfirmadoEm: m.sgpConfirmadoEm?.toISOString() ?? null,
    confirmadoEm: m.confirmadoEm?.toISOString() ?? null,
    solicitouReagendamento: m.solicitouReagendamento,
    lembreteEnviadoEm: m.lembreteEnviadoEm?.toISOString() ?? null,
    remarcacoesCliente: m.remarcacoesCliente,
    tipoClasse: classificarTipoOs(tipoOs, categoria),
    os: os
      ? {
          id: os.id,
          status: os.status,
          clienteNome: os.clienteNome,
          telefone: os.telefone,
          logradouro: os.logradouro,
          numero: os.numero,
          bairro: os.bairro,
          cidade: os.cidade,
          pop: os.pop,
          conteudo: os.conteudo,
          tipoOs,
          categoria,
          categoriaCor: os.tipoOs?.categoria?.cor ?? null,
          tecnico: os.tecnico
            ? { id: os.tecnico.id, nome: os.tecnico.nomeExibicao || os.tecnico.nome }
            : null,
        }
      : null,
  };
}

const SELECT_PARADA = {
  id: true,
  sgpOsId: true,
  dia: true,
  turno: true,
  ordemRota: true,
  regiao: true,
  fila: true,
  origem: true,
  marcadoPor: true,
  observacao: true,
  sgpConfirmadoEm: true,
  confirmadoEm: true,
  solicitouReagendamento: true,
  lembreteEnviadoEm: true,
  remarcacoesCliente: true,
  ordemServico: {
    select: {
      id: true,
      status: true,
      clienteNome: true,
      telefone: true,
      logradouro: true,
      numero: true,
      bairro: true,
      cidade: true,
      pop: true,
      conteudo: true,
      tecnico: { select: { id: true, nome: true, nomeExibicao: true } },
      tipoOs: { select: { descricao: true, categoria: { select: { nome: true, cor: true } } } },
    },
  },
} as const;

/** `GET /grade` — grade dia x turno com quebra deste provedor + feriados + pendentes. */
parceiroAgendaRouter.get(
  "/grade",
  asyncHandler(async (req, res) => {
    const hoje = agenda.diaBrDe(new Date());
    const q = z
      .object({
        de: DIA_PARAM.optional(),
        ate: DIA_PARAM.optional(),
        regiao: z.string().trim().min(1).optional(),
      })
      .parse(req.query);
    const de = q.de ?? hoje;
    const ateSolicitado = q.ate ?? agenda.somarDias(de, 6);
    const ateMax = agenda.somarDias(de, 31);
    const ate = ateSolicitado > ateMax ? ateMax : ateSolicitado < de ? de : ateSolicitado;

    const provedorId = req.provedorParceiroId!;
    const [config, vagas, feriados, marcacoesProvedor, totalPendentes] = await Promise.all([
      agenda.lerConfig(),
      agenda.grade({ de, ate, regiao: q.regiao }),
      agenda.proximosFeriadosDoBanco(31),
      prisma.agendamento.findMany({
        where: {
          provedorId,
          status: "marcado",
          dia: { gte: agenda.dataDoDia(de), lte: agenda.dataDoDia(ate) },
        },
        select: {
          dia: true,
          turno: true,
          confirmadoEm: true,
          ordemServico: { select: { tipoOs: { select: { descricao: true, categoria: { select: { nome: true } } } } } },
        },
      }),
      prisma.ordemServico.count({
        where: {
          provedorId,
          agendamento: null,
          status: { notIn: ["concluida", "cancelada"] },
        },
      }),
    ]);

    const resumoSlot = new Map<string, { totalProvedor: number; instalacao: number; reparo: number; outros: number; confirmadas: number }>();
    for (const m of marcacoesProvedor) {
      const chave = `${m.dia.toISOString().slice(0, 10)}|${m.turno}`;
      const atual = resumoSlot.get(chave) ?? { totalProvedor: 0, instalacao: 0, reparo: 0, outros: 0, confirmadas: 0 };
      atual.totalProvedor += 1;
      if (m.confirmadoEm) atual.confirmadas += 1;
      const cls = classificarTipoOs(m.ordemServico?.tipoOs?.descricao, m.ordemServico?.tipoOs?.categoria?.nome);
      atual[cls] += 1;
      resumoSlot.set(chave, atual);
    }

    res.json({
      de,
      ate,
      config,
      feriados,
      totalPendentes,
      vagas: vagas.map((v) => {
        const extra = resumoSlot.get(`${v.dia}|${v.turno}`) ?? {
          totalProvedor: 0,
          instalacao: 0,
          reparo: 0,
          outros: 0,
          confirmadas: 0,
        };
        return { ...v, ...extra };
      }),
    });
  }),
);

/** `GET /turno` — visitas marcadas num dia (e turno opcional) deste provedor. */
parceiroAgendaRouter.get(
  "/turno",
  asyncHandler(async (req, res) => {
    const q = z
      .object({
        dia: DIA_PARAM,
        turno: z.enum(TURNOS_AGENDA).optional(),
        regiao: z.string().trim().min(1).optional(),
        tecnicoId: z.string().trim().min(1).optional(),
        busca: z.string().trim().min(1).optional(),
      })
      .parse(req.query);

    const linhas = await prisma.agendamento.findMany({
      where: {
        provedorId: req.provedorParceiroId!,
        dia: agenda.dataDoDia(q.dia),
        ...(q.turno ? { turno: q.turno } : {}),
        status: "marcado",
      },
      orderBy: [{ turno: "asc" }, { ordemRota: { sort: "asc", nulls: "last" } }, { criadoEm: "asc" }],
      select: SELECT_PARADA,
    });

    const buscaNorm = q.busca?.toLowerCase() ?? "";
    const regNorm = q.regiao?.toLowerCase() ?? "";
    let itens = linhas.map(formatarParada);

    if (regNorm) {
      itens = itens.filter((i) =>
        [i.regiao, i.os?.bairro, i.os?.cidade, i.os?.pop]
          .filter(Boolean)
          .some((v) => v!.toLowerCase().includes(regNorm)),
      );
    }
    if (q.tecnicoId === "__sem__") {
      itens = itens.filter((i) => !i.os?.tecnico);
    } else if (q.tecnicoId) {
      itens = itens.filter((i) => i.os?.tecnico?.id === q.tecnicoId);
    }
    if (buscaNorm) {
      itens = itens.filter((i) =>
        [
          i.sgpOsId,
          i.marcadoPor,
          i.observacao,
          i.regiao,
          i.os?.clienteNome,
          i.os?.telefone,
          i.os?.logradouro,
          i.os?.bairro,
          i.os?.cidade,
          i.os?.pop,
          i.os?.tipoOs,
          i.os?.tecnico?.nome,
        ]
          .filter(Boolean)
          .some((v) => v!.toLowerCase().includes(buscaNorm)),
      );
    }

    res.json({ dia: q.dia, turno: q.turno ?? null, itens });
  }),
);

/** `GET /pendentes` — OS abertas no espelho ainda sem agendamento ativo. */
parceiroAgendaRouter.get(
  "/pendentes",
  asyncHandler(async (req, res) => {
    const q = z
      .object({
        busca: z.string().trim().min(1).optional(),
        regiao: z.string().trim().min(1).optional(),
        tipo: z.enum(["todos", "instalacao", "reparo", "outros"]).optional(),
        limite: z.coerce.number().int().min(1).max(200).default(80),
      })
      .parse(req.query);

    const baseWhere = {
      provedorId: req.provedorParceiroId!,
      agendamento: null,
      status: { notIn: ["concluida" as const, "cancelada" as const] },
    };

    const [total, linhas] = await Promise.all([
      prisma.ordemServico.count({ where: baseWhere }),
      prisma.ordemServico.findMany({
        where: baseWhere,
        orderBy: [{ dataCadastro: "desc" }, { criadoEm: "desc" }],
        take: 250,
        select: {
          id: true,
          sgpOsId: true,
          status: true,
          clienteNome: true,
          telefone: true,
          logradouro: true,
          numero: true,
          bairro: true,
          cidade: true,
          pop: true,
          conteudo: true,
          dataCadastro: true,
          criadoEm: true,
          tipoOs: { select: { descricao: true, categoria: { select: { nome: true, cor: true } } } },
        },
      }),
    ]);

    const buscaNorm = q.busca?.toLowerCase() ?? "";
    const regNorm = q.regiao?.toLowerCase() ?? "";

    let itens = linhas.map((os) => {
      const tipoOs = os.tipoOs?.descricao ?? null;
      const categoria = os.tipoOs?.categoria?.nome ?? null;
      return {
        id: os.id,
        sgpOsId: os.sgpOsId,
        status: os.status,
        clienteNome: os.clienteNome,
        telefone: os.telefone,
        logradouro: os.logradouro,
        numero: os.numero,
        bairro: os.bairro,
        cidade: os.cidade,
        pop: os.pop,
        conteudo: os.conteudo,
        abertaEm: (os.dataCadastro ?? os.criadoEm).toISOString(),
        tipoOs,
        categoria,
        categoriaCor: os.tipoOs?.categoria?.cor ?? null,
        tipoClasse: classificarTipoOs(tipoOs, categoria),
      };
    });

    if (q.tipo && q.tipo !== "todos") {
      itens = itens.filter((i) => i.tipoClasse === q.tipo);
    }
    if (regNorm) {
      itens = itens.filter((i) =>
        [i.bairro, i.cidade, i.pop].filter(Boolean).some((v) => v!.toLowerCase().includes(regNorm)),
      );
    }
    if (buscaNorm) {
      itens = itens.filter((i) =>
        [i.sgpOsId, i.clienteNome, i.telefone, i.logradouro, i.bairro, i.cidade, i.pop, i.tipoOs, i.conteudo]
          .filter(Boolean)
          .some((v) => v!.toLowerCase().includes(buscaNorm)),
      );
    }

    res.json({ total, itens: itens.slice(0, q.limite) });
  }),
);

/** `PATCH /marcacao/:sgpOsId` — remarca, edita obs, confirma ou atribui tecnico. */
parceiroAgendaRouter.patch(
  "/marcacao/:sgpOsId",
  asyncHandler(async (req, res) => {
    const b = z
      .object({
        dia: DIA_PARAM.optional(),
        turno: z.enum(TURNOS_AGENDA).optional(),
        regiao: z.string().trim().min(1).nullish(),
        observacao: z.string().trim().max(500).nullish(),
        confirmada: z.boolean().optional(),
        tecnicoId: z.string().uuid().nullable().optional(),
        por: z.enum(["ia", "humano", "cliente"]).default("humano"),
        marcadoPor: z.string().trim().max(120).nullish(),
      })
      .parse(req.body);

    const provedorId = req.provedorParceiroId!;
    const sgpOsId = req.params.sgpOsId;
    const existente = await prisma.agendamento.findUnique({
      where: { provedorId_sgpOsId: { provedorId, sgpOsId } },
      select: { id: true, dia: true, turno: true, status: true, observacao: true, regiao: true },
    });
    if (!existente || existente.status !== "marcado") {
      throw new HttpError(404, "Nao ha visita marcada para esta OS");
    }

    const diaAtual = existente.dia.toISOString().slice(0, 10);
    const novoDia = b.dia ?? diaAtual;
    const novoTurno = b.turno ?? (existente.turno as TurnoAgenda);
    const mudouJanela = novoDia !== diaAtual || novoTurno !== existente.turno;

    if (mudouJanela) {
      const m = await agenda.marcar({
        provedorId,
        sgpOsId,
        dia: novoDia,
        turno: novoTurno,
        regiao: b.regiao === undefined ? existente.regiao : b.regiao,
        origem: ORIGEM[b.por],
        marcadoPor: b.marcadoPor ?? null,
        observacao: b.observacao,
      });
      void agenda.enviarAoSgp(m.id);
    } else if (b.observacao !== undefined || b.regiao !== undefined) {
      await prisma.agendamento.update({
        where: { id: existente.id },
        data: {
          ...(b.observacao !== undefined ? { observacao: b.observacao } : {}),
          ...(b.regiao !== undefined ? { regiao: b.regiao } : {}),
        },
      });
    }

    if (b.confirmada === true) {
      await agenda.confirmarPeloCliente(provedorId, sgpOsId);
    } else if (b.confirmada === false) {
      await prisma.agendamento.update({
        where: { id: existente.id },
        data: { confirmadoEm: null },
      });
    }

    if (b.tecnicoId !== undefined) {
      const os = await prisma.ordemServico.findUnique({
        where: { provedorId_sgpOsId: { provedorId, sgpOsId } },
        select: { id: true },
      });
      if (!os) throw new HttpError(404, "OS ainda nao sincronizada no ISPhub para atribuir tecnico");
      if (b.tecnicoId === null) {
        await prisma.ordemServico.update({ where: { id: os.id }, data: { tecnicoId: null } });
      } else {
        await atribuirTecnico(os.id, b.tecnicoId, null, b.marcadoPor ?? "atendai");
      }
    }

    const atualizado = await prisma.agendamento.findUniqueOrThrow({
      where: { id: existente.id },
      select: SELECT_PARADA,
    });
    res.json(formatarParada(atualizado));
  }),
);

/** `GET /tecnicos` — tecnicos ativos disponiveis para filtro e atribuicao. */
parceiroAgendaRouter.get(
  "/tecnicos",
  asyncHandler(async (_req, res) => {
    const tecnicos = await prisma.usuario.findMany({
      where: { role: UserRole.TECNICO, ativo: true },
      orderBy: { nome: "asc" },
      select: { id: true, nome: true, nomeExibicao: true },
    });
    res.json({
      tecnicos: tecnicos.map((t) => ({ id: t.id, nome: t.nomeExibicao || t.nome })),
    });
  }),
);

/** `GET /config` & `PUT /config` — leitura e ajuste de limites da grade. */
parceiroAgendaRouter.get(
  "/config",
  asyncHandler(async (_req, res) => {
    res.json(await agenda.lerConfig());
  }),
);

parceiroAgendaRouter.put(
  "/config",
  asyncHandler(async (req, res) => {
    const b = z
      .object({
        vagasManha: z.number().int().min(0).max(500),
        vagasTarde: z.number().int().min(0).max(500),
        vagasDia: z.number().int().min(0).max(1000).nullable(),
        tetoRegiao: z.number().int().min(1).max(500).nullable(),
        diasAtendidos: z.array(z.number().int().min(0).max(6)).min(1).max(7),
        horizonteDias: z.number().int().min(1).max(90),
        antecedenciaMin: z.number().int().min(0).max(10_080),
        remarcacoesMaxCliente: z.number().int().min(0).max(10),
        vagasDomingo: z.number().int().min(0).max(500).nullable(),
      })
      .partial()
      .parse(req.body);
    res.json(await agenda.salvarConfig(b));
  }),
);

/** `GET /excecoes`, `POST /excecoes`, `DELETE /excecoes/:id` — feriados e bloqueios. */
parceiroAgendaRouter.get(
  "/excecoes",
  asyncHandler(async (_req, res) => {
    const [excecoes, feriadosCalculados] = await Promise.all([
      agenda.listarExcecoes(),
      agenda.proximosFeriadosDoBanco(60),
    ]);
    res.json({
      excecoes: excecoes.map((e) => ({ ...e, dia: e.dia.toISOString().slice(0, 10) })),
      feriadosCalculados,
    });
  }),
);

parceiroAgendaRouter.post(
  "/excecoes",
  asyncHandler(async (req, res) => {
    const b = z
      .object({
        dia: DIA_PARAM,
        atende: z.boolean().default(false),
        motivo: z.string().trim().min(1).max(120),
        abrangencia: z.enum(["nacional", "estadual", "municipal"]).default("estadual"),
        municipio: z.string().trim().max(80).nullish(),
        definidoPor: z.string().trim().max(120).nullish(),
      })
      .superRefine((v, ctx) => {
        if (v.abrangencia === "municipal" && !v.municipio?.trim()) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["municipio"],
            message: "Informe o município para feriado municipal.",
          });
        }
      })
      .parse(req.body);
    await agenda.salvarExcecao(b);
    const excecoes = await agenda.listarExcecoes();
    res.status(201).json({
      excecoes: excecoes.map((e) => ({ ...e, dia: e.dia.toISOString().slice(0, 10) })),
    });
  }),
);

parceiroAgendaRouter.delete(
  "/excecoes/:id",
  asyncHandler(async (req, res) => {
    const idOuDia = z.string().trim().min(1).parse(req.params.id);
    await agenda.removerExcecao(idOuDia);
    const excecoes = await agenda.listarExcecoes();
    res.json({
      excecoes: excecoes.map((e) => ({ ...e, dia: e.dia.toISOString().slice(0, 10) })),
    });
  }),
);

/** `GET /planilha/status` — ultima rodada e estrutura capturada do .xlsx. */
parceiroAgendaRouter.get(
  "/planilha/status",
  asyncHandler(async (_req, res) => {
    res.json({
      rodada: ultimaRodadaPlanilha(),
      estrutura: ultimaEstruturaPlanilha(),
    });
  }),
);
