import { timingSafeEqual } from "node:crypto";
import express, { Router, type Request, type Response } from "express";
import rateLimit from "express-rate-limit";
import { env } from "../config/env.js";
import { verificarIdTokenGoogle } from "../lib/googleIdToken.js";
import { asyncHandler } from "../middleware/errorHandler.js";
import { pendenciasPlanilha, registrarWebhook } from "../services/planilhaEscritaService.js";
import { agendarPlanilha, resumoRodada, ultimaRodadaPlanilha } from "../services/planilhaSyncService.js";

/**
 * `POST /api/planilha/receber` — o Apps Script da conta Google que enxerga a
 * planilha de agendamento manda o .xlsx cru aqui a cada 15 min.
 *
 * Quem chama se prova de um de dois jeitos, ambos independentes da chave isk_
 * do parceiro ("Ligar agendamento" regera a isk_ e derrubaria o robo junto):
 *  - **identidade Google** (preferido): o script manda `ScriptApp.getIdentityToken()`
 *    e o e-mail tem de estar em PLANILHA_SYNC_EMAILS — nenhum segredo a guardar;
 *  - **segredo** PLANILHA_SYNC_TOKEN, pra quem nao puder usar a identidade.
 * O provedor vem da env, nunca do pedido. Sem as envs, a rota nem existe (404).
 */

/** Comparacao em tempo constante; segredo curto demais conta como nao configurado. */
export function tokenConfere(recebido: string | undefined, esperado: string | undefined): boolean {
  if (!esperado || esperado.length < 32 || !recebido) return false;
  const a = Buffer.from(recebido);
  const b = Buffer.from(esperado);
  return a.length === b.length && timingSafeEqual(a, b);
}

export const planilhaReceberRouter = Router();

// O script manda 1 vez a cada 15 min; 10/min ja e folga e trava tentativa de segredo.
planilhaReceberRouter.use(rateLimit({ windowMs: 60_000, limit: 10, standardHeaders: true, legacyHeaders: false }));

/**
 * Mesma prova para as duas rotas do Apps Script. Responde 404/401 e devolve
 * false quando nao passa; o provedor vem sempre da env.
 */
async function autorizarAppsScript(req: Request, res: Response): Promise<boolean> {
  const emails = (env.PLANILHA_SYNC_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
  if (!env.PLANILHA_SYNC_PROVEDOR || (!env.PLANILHA_SYNC_TOKEN && emails.length === 0)) {
    res.status(404).end();
    return false;
  }
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, "") ?? "";
  let autorizado = tokenConfere(token, env.PLANILHA_SYNC_TOKEN);
  if (!autorizado && emails.length) {
    const id = await verificarIdTokenGoogle(token);
    autorizado = !!id && emails.includes(id.email) && (!env.PLANILHA_SYNC_AUD || id.aud === env.PLANILHA_SYNC_AUD);
    if (id && !autorizado) console.warn(`[planilha-sync] identidade recusada: ${id.email} (aud ${id.aud})`);
  }
  if (!autorizado) {
    res.status(401).json({ error: "não autorizado" });
    return false;
  }
  // O script publicado como app da web diz onde chamar para escrever na hora.
  registrarWebhook(req.header("x-planilha-webhook"), req.header("x-planilha-segredo"));
  return true;
}

/**
 * `GET /api/planilha/pendencias` — TEMPORARIO (ISPhub -> planilha): o que o
 * Apps Script deve escrever no .xlsx para a planilha refletir as marcacoes
 * feitas no ISPhub. Ver planilhaEscritaService.
 */
planilhaReceberRouter.get(
  "/pendencias",
  asyncHandler(async (req, res) => {
    if (!(await autorizarAppsScript(req, res))) return;
    res.json(await pendenciasPlanilha());
  }),
);

planilhaReceberRouter.post(
  "/receber",
  express.raw({ type: () => true, limit: "5mb" }),
  asyncHandler(async (req, res) => {
    if (!(await autorizarAppsScript(req, res))) return;
    const buf = req.body as Buffer;
    if (!Buffer.isBuffer(buf) || buf.length < 100) {
      res.status(400).json({ error: "corpo vazio: mande o .xlsx cru (application/octet-stream)" });
      return;
    }
    // Responde ja e processa em segundo plano: o Apps Script desiste em ~8 s e a
    // rodada leva 7–9 s. `erro`/`trava` nulos aqui = "recebido"; o resultado da
    // rodada sai no log e em GET /agenda/planilha (e problema vira notificacao).
    const estado = agendarPlanilha(buf, env.PLANILHA_SYNC_PROVEDOR!);
    const anterior = ultimaRodadaPlanilha();
    res.json({ recebido: true, estado, erro: null, trava: null, rodadaAnterior: anterior ? resumoRodada(anterior) : null });
  }),
);
