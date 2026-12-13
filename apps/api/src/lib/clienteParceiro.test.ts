import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { chaveTelefone, documentoValido, telefoneConfere } from "./clienteParceiro.js";

describe("busca por cliente — telefone", () => {
  it("usa os últimos 8 dígitos, com ou sem DDI, DDD, máscara e o 9", () => {
    expect(chaveTelefone("+55 (84) 99999-1234")).toBe("99991234");
    expect(chaveTelefone("8499991234")).toBe("99991234");
    expect(chaveTelefone("1234")).toBeNull();
  });

  it("confere o mesmo número escrito de outro jeito", () => {
    const k = chaveTelefone("5584999991234")!;
    expect(telefoneConfere("(84) 99999-1234", k)).toBe(true);
    expect(telefoneConfere("84 9999-1234", k)).toBe(true);
    expect(telefoneConfere("(84) 98888-0000", k)).toBe(false);
    expect(telefoneConfere(null, k)).toBe(false);
  });

  it("confere cada número do campo sozinho, sem casar a emenda de dois", () => {
    const k = chaveTelefone("84 3333 4444")!;
    expect(telefoneConfere("(84) 99999-1234 / (84) 3333-4444", k)).toBe(true);
    // "...1234" + "3333..." emendados dariam "12343333": não pode casar.
    const emenda = chaveTelefone("12343333")!;
    expect(telefoneConfere("(84) 99999-1234 / 3333-4444", emenda)).toBe(false);
  });
});

describe("busca por cliente — documento", () => {
  it("aceita CPF e CNPJ com máscara, recusa outro tamanho", () => {
    expect(documentoValido("123.456.789-09")).toBe("12345678909");
    expect(documentoValido("12.345.678/0001-90")).toBe("12345678000190");
    expect(documentoValido("12345")).toBeNull();
  });
});

describe("rotas novas do parceiro — escopo", () => {
  const fonte = readFileSync(fileURLToPath(new URL("../routes/parceiroAgenda.ts", import.meta.url)), "utf8");
  const trecho = (rota: string) => {
    const ini = fonte.indexOf(rota);
    return fonte.slice(ini, fonte.indexOf("parceiroAgendaRouter.", ini));
  };

  it("/cliente filtra pelo provedor da chave", () => {
    const h = trecho('"/cliente"');
    expect(h).toContain("req.provedorParceiroId!");
    expect(h).toContain('"provedorId" = ${provedorId}');
    expect(h).toContain("where: { id: { in: ids }, provedorId }");
  });

  it("/os/:sgpOsId/avaliacao busca pela chave e só avalia concluída", () => {
    const h = trecho('"/os/:sgpOsId/avaliacao"');
    expect(h).toContain("provedorId: req.provedorParceiroId!");
    expect(h).toContain('os.status !== "concluida"');
  });
});
