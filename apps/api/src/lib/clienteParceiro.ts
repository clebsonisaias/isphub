/**
 * Busca de OS pelo CLIENTE, para o parceiro (AtendAI).
 *
 * O cliente que escreve "cade o tecnico?" nao sabe o numero da OS. A conversa
 * sabe o telefone dele, e as vezes o CPF ou o contrato. Isto aqui e a parte
 * pura dessa busca: como reconhecer o mesmo telefone escrito de jeitos
 * diferentes. A consulta ao banco fica na rota.
 */

/**
 * Os ultimos 8 digitos do telefone consultado: o pedaco que sobrevive a tudo
 * que muda entre cadastros (DDI 55, DDD, o 9 da frente, mascara). Menos de 8
 * digitos nao e telefone, e devolve null.
 */
export function chaveTelefone(bruto: string): string | null {
  const d = bruto.replace(/\D/g, "");
  return d.length >= 8 ? d.slice(-8) : null;
}

/**
 * O telefone do cadastro (como veio do SGP) e o da consulta sao o mesmo?
 *
 * O campo do SGP pode trazer mais de um numero ("(84) 99999-8888 / 3333-4444").
 * Comparar so os digitos do campo inteiro casaria um numero com o fim de um e o
 * comeco do outro, entao cada numero e conferido sozinho.
 */
export function telefoneConfere(cadastro: string | null | undefined, chave: string): boolean {
  if (!cadastro) return false;
  const pedacos = cadastro.split(/[/,;|]|\s{2,}|\s+e\s+|\s+ou\s+/i);
  return pedacos.some((p) => {
    const d = p.replace(/\D/g, "");
    return d.length >= 8 && d.endsWith(chave);
  });
}

/** CPF ou CNPJ, so digitos. Outro tamanho nao e documento. */
export function documentoValido(bruto: string): string | null {
  const d = bruto.replace(/\D/g, "");
  return d.length === 11 || d.length === 14 ? d : null;
}
