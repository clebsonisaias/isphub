import { describe, expect, it } from "vitest";
import { decidirLinha, type LinhaPlanilha } from "@isphub/shared";
import { chavePendencias, deveAvisar, pendenciasDaPlanilha, type MarcacaoParaPlanilha } from "./planilhaEscritaService.js";

const hoje = "2026-12-14";
const linha = (o: Partial<LinhaPlanilha> = {}): LinhaPlanilha => ({
  os: "213221", dia: "2026-12-16", turno: "manha", status: "Agendada", atendente: "Marília", aba: "reparo", ...o,
});
const m = (o: Partial<MarcacaoParaPlanilha> = {}): MarcacaoParaPlanilha => ({
  os: "213221", dia: "2026-12-16", turno: "manha", status: "marcado", origem: "atendai_ia", fila: "normal",
  marcadoPor: "IA", criadoEm: new Date("2026-12-14T13:00:00Z"), aba: "instalacao",
  cliente: "FULANO", telefone: "(84) 9999-0000", bairro: "CENTRO", endereco: "RUA A 10", ...o,
});

describe("ISPhub -> planilha: o que falta escrever", () => {
  it("marcacao do ISPhub sem linha na planilha vira linha nova, na aba do tipo da OS", () => {
    const [p, ...resto] = pendenciasDaPlanilha([], [m()], hoje);
    expect(resto).toEqual([]);
    expect(p).toMatchObject({
      acao: "marcar", os: "213221", aba: "instalacao", dia: "2026-12-16", turno: "manha",
      registro: "2026-12-14", atendente: "AtendAI (IA)", cliente: "FULANO",
      observacao: "Marcado no ISPhub (AtendAI (IA))",
    });
  });

  it("quem marcou pelo painel aparece como atendente", () => {
    const [p] = pendenciasDaPlanilha([], [m({ origem: "isphub", marcadoPor: "Anna Clara" })], hoje);
    expect(p).toMatchObject({ atendente: "Anna Clara", observacao: "Marcado no ISPhub (painel por Anna Clara)" });
  });

  it("linha igual a marcacao: nada (e o que impede escrever duas vezes)", () => {
    expect(pendenciasDaPlanilha([linha()], [m()], hoje)).toEqual([]);
  });

  it("veio da planilha: nunca volta pra ela", () => {
    expect(pendenciasDaPlanilha([], [m({ origem: "planilha" })], hoje)).toEqual([]);
  });

  it("remarcada no ISPhub: atualiza a linha ativa, na aba onde ela esta", () => {
    const [p] = pendenciasDaPlanilha([linha({ aba: "reparo" })], [m({ dia: "2026-12-18", turno: "tarde" })], hoje);
    expect(p).toMatchObject({
      acao: "remarcar", aba: "reparo", dia: "2026-12-18", turno: "tarde", diaAnterior: "2026-12-16", turnoAnterior: "manha",
    });
  });

  it("linha concluida/cancelada nao conta: visita nova vira linha nova", () => {
    const [p] = pendenciasDaPlanilha([linha({ status: "Concluída" })], [m()], hoje);
    expect(p?.acao).toBe("marcar");
  });

  it("desmarcada no ISPhub com a linha ainda ativa na mesma data: risca", () => {
    const [p] = pendenciasDaPlanilha([linha()], [m({ status: "cancelado", origem: "planilha" })], hoje);
    expect(p).toMatchObject({ acao: "desmarcar", os: "213221", aba: "reparo", dia: "2026-12-16", turno: "manha" });
  });

  it("desmarcada mas a linha ja esta cancelada ou em outra data: nada", () => {
    expect(pendenciasDaPlanilha([linha({ status: "Cancelada" })], [m({ status: "cancelado" })], hoje)).toEqual([]);
    expect(pendenciasDaPlanilha([linha({ dia: "2026-12-20" })], [m({ status: "cancelado" })], hoje)).toEqual([]);
  });

  it("data passada e retirada ficam de fora", () => {
    expect(pendenciasDaPlanilha([], [m({ dia: "2026-12-13" })], hoje)).toEqual([]);
    expect(pendenciasDaPlanilha([], [m({ fila: "retirada" })], hoje)).toEqual([]);
  });

  it("sem laco: a linha escrita, lida de volta pelo robo, nao muda nada", () => {
    const atual = { id: "a1", dia: "2026-12-16", turno: "manha" as const, status: "marcado", origem: "atendai_ia", observacao: null };
    expect(decidirLinha({ linha: linha(), atual, hoje, osAberta: true })).toEqual({ tipo: "nada" });
  });

  it("robo nao remarca a visita que o ISPhub desmarcou antes de a linha ser riscada", () => {
    const atual = { id: "a1", dia: "2026-12-16", turno: "manha" as const, status: "cancelado", origem: "planilha", observacao: null };
    expect(decidirLinha({ linha: linha(), atual, hoje, osAberta: true })).toEqual({ tipo: "nada" });
    // Em outra data, a planilha ainda pode marcar de novo.
    expect(decidirLinha({ linha: linha({ dia: "2026-12-18" }), atual, hoje, osAberta: true })).toEqual({ tipo: "marcar" });
  });
});

describe("aviso na hora ao Apps Script", () => {
  const p = (os: string) => ({ acao: "marcar" as const, os, aba: "reparo" as const, dia: "2026-12-16", turno: "manha" as const });

  it("lista vazia nunca avisa", () => {
    expect(deveAvisar("", null, 0)).toBe(false);
  });

  it("lista nova avisa; a mesma lista so de novo depois de 3 min", () => {
    const chave = chavePendencias([p("1"), p("2")]);
    expect(chave).toBe(chavePendencias([p("2"), p("1")]));
    expect(deveAvisar(chave, null, 0)).toBe(true);
    expect(deveAvisar(chave, { chave, em: 0 }, 60_000)).toBe(false);
    expect(deveAvisar(chave, { chave, em: 0 }, 180_000)).toBe(true);
    expect(deveAvisar(chavePendencias([p("3")]), { chave, em: 0 }, 1_000)).toBe(true);
  });
});
