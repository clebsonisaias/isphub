import cron from "node-cron";
import { rodarAvisos } from "../services/avisoParceiroService.js";

/**
 * Avisos de andamento para o AtendAI: a cada minuto, enfileira os eventos novos
 * e manda os pendentes. So age para provedor com a chave ligada
 * (`AtendaiConfig.avisosEventosAtivo`).
 */
export async function tickAvisoParceiro() {
  const r = await rodarAvisos();
  if (r.erro) console.error("[aviso-parceiro-scheduler] rodada interrompida:", r.erro);
  if (r.enviados || r.falhas) {
    console.log(`[aviso-parceiro-scheduler] enfileirados=${r.enfileirados} enviados=${r.enviados} falhas=${r.falhas}`);
  }
}

export function startAvisoParceiroScheduler() {
  cron.schedule("* * * * *", () => {
    void tickAvisoParceiro();
  });
  console.log("[aviso-parceiro-scheduler] ativo (a cada 1 min; só age com os avisos ligados no provedor)");
}
