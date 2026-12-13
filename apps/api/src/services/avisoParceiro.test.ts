import { describe, expect, it } from "vitest";
import { AtendaiIndisponivel } from "./atendaiService.js";
import { avisoDeAgenda, avisoDeStatus, classificarFalha } from "./avisoParceiroService.js";

describe("avisos ao AtendAI — o que vira aviso", () => {
  it("status da OS que interessam ao atendimento", () => {
    expect(avisoDeStatus("em_deslocamento")).toBe("tecnico_a_caminho");
    expect(avisoDeStatus("em_execucao")).toBe("atendimento_iniciado");
    expect(avisoDeStatus("concluida")).toBe("os_concluida");
    expect(avisoDeStatus("cancelada")).toBe("os_cancelada");
    expect(avisoDeStatus("aberta")).toBeNull();
    expect(avisoDeStatus(null)).toBeNull();
  });

  it("agenda: avisa o que foi feito por fora do AtendAI, sem eco do que ele fez", () => {
    expect(avisoDeAgenda("remarcado", "isphub")).toBe("visita_remarcada");
    expect(avisoDeAgenda("desmarcado", "sgp")).toBe("visita_desmarcada");
    expect(avisoDeAgenda("marcado", "cliente")).toBe("visita_marcada");
    expect(avisoDeAgenda("marcado", "atendai_ia")).toBeNull();
    expect(avisoDeAgenda("desmarcado", "atendai_humano")).toBeNull();
    expect(avisoDeAgenda("confirmado", "isphub")).toBeNull();
  });
});

describe("avisos ao AtendAI — falha de envio", () => {
  it("AtendAI fora, chave errada ou sem a rota: para sem gastar tentativa", () => {
    for (const st of [500, 503, 401, 403, 404, 429]) {
      expect(classificarFalha(new AtendaiIndisponivel(st, "x"))).toBe("parar");
    }
    expect(classificarFalha(new Error("fetch failed"))).toBe("parar");
  });

  it("recusa do próprio aviso conta tentativa", () => {
    expect(classificarFalha(new AtendaiIndisponivel(400, "x"))).toBe("contar");
    expect(classificarFalha(new AtendaiIndisponivel(422, "x"))).toBe("contar");
  });
});
