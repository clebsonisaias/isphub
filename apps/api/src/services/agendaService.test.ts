import { describe, expect, it } from "vitest";
import { capacidadeDerivada, inicioDoDiaBr, planejarRedistribuicao, type AgendaConfigDto } from "@isphub/shared";
import type { ExcecaoAgendaDto } from "@isphub/shared";
import {
  chaveJanela,
  podeClienteRemarcar,
  diaBrDe,
  diaDaSemana,
  inicioDoTurno,
  montarGrade,
  proximasVagas,
  proximosFeriados,
  resumirMarcacoes,
  somarDias,
  turnoBrDe,
  vagaDe,
  type Ocupacao,
} from "./agendaService.js";

const CONFIG: AgendaConfigDto = {
  vagasManha: 20,
  vagasTarde: 20,
  vagasDia: null,
  tetoRegiao: null,
  diasAtendidos: [1, 2, 3, 4, 5, 6],
  horizonteDias: 14,
  antecedenciaMin: 120,
  remarcacoesMaxCliente: 2,
  baseLat: null,
  baseLng: null,
  vagasPorTecnico: null,
};

/** Quarta-feira, 10/09/2026, 07:00 em Natal (10:00 UTC). */
const QUARTA_7H = new Date("2026-09-10T10:00:00.000Z");
const QUARTA = "2026-09-10";

const ocupada = (n: number, naRegiao: number | null = null): Ocupacao => ({
  total: n,
  instalacao: n,
  reparo: 0,
  regiao: naRegiao,
});

describe("dia e turno no fuso do Brasil", () => {
  it("22h em Natal ainda e o mesmo dia, mesmo sendo o dia seguinte em UTC", () => {
    // 2026-09-10 22:00 BR = 2026-09-11 01:00 UTC. Ingenuidade aqui empurraria
    // toda OS do fim da noite pra agenda de amanha.
    expect(diaBrDe(new Date("2026-09-11T01:00:00.000Z"))).toBe("2026-09-10");
  });

  it("meio-dia e a virada entre manha e tarde", () => {
    expect(turnoBrDe(new Date("2026-09-10T14:59:00.000Z"))).toBe("manha"); // 11:59 BR
    expect(turnoBrDe(new Date("2026-09-10T15:00:00.000Z"))).toBe("tarde"); // 12:00 BR
  });

  it("somarDias atravessa a virada de mes sem mexer no fuso", () => {
    expect(somarDias("2026-09-30", 1)).toBe("2026-10-01");
    expect(diaDaSemana("2026-09-10")).toBe(4); // quinta
  });

  it("o turno da manha comeca as 8h de Natal (11h UTC)", () => {
    expect(inicioDoTurno(QUARTA, "manha").toISOString()).toBe("2026-09-10T11:00:00.000Z");
    expect(inicioDoTurno(QUARTA, "tarde").toISOString()).toBe("2026-09-10T16:00:00.000Z");
  });
});

describe("vagaDe", () => {
  it("turno vazio oferece a capacidade inteira", () => {
    const v = vagaDe({ dia: "2026-09-11", turno: "manha", config: CONFIG, agora: QUARTA_7H });
    expect(v).toMatchObject({ capacidade: 20, ocupadas: 0, livres: 20, bloqueio: null });
  });

  it("na vaga 19 ainda cabe uma; na 20 lota", () => {
    const quase = vagaDe({ dia: "2026-09-11", turno: "manha", config: CONFIG, ocupacao: ocupada(19), agora: QUARTA_7H });
    expect(quase).toMatchObject({ livres: 1, bloqueio: null });

    const cheia = vagaDe({ dia: "2026-09-11", turno: "manha", config: CONFIG, ocupacao: ocupada(20), agora: QUARTA_7H });
    expect(cheia).toMatchObject({ livres: 0, bloqueio: "lotado" });
  });

  it("domingo nao e ofertado nem com a agenda vazia", () => {
    // 2026-09-13 e domingo.
    expect(diaDaSemana("2026-09-13")).toBe(0);
    const v = vagaDe({ dia: "2026-09-13", turno: "manha", config: CONFIG, agora: QUARTA_7H });
    expect(v.bloqueio).toBe("dia_nao_atendido");
  });

  it("sabado: a manha oferece a capacidade inteira, a tarde nao existe", () => {
    // 2026-09-12 e sabado.
    expect(diaDaSemana("2026-09-12")).toBe(6);
    const manha = vagaDe({ dia: "2026-09-12", turno: "manha", config: CONFIG, agora: QUARTA_7H });
    expect(manha).toMatchObject({ livres: 20, bloqueio: null });

    const tarde = vagaDe({ dia: "2026-09-12", turno: "tarde", config: CONFIG, agora: QUARTA_7H });
    expect(tarde).toMatchObject({ livres: 0, bloqueio: "turno_nao_atendido" });
  });

  it("a partir de 16/12/2026 o sabado atende o dia todo", () => {
    // 2026-12-19 e o primeiro sabado depois da mudanca.
    expect(diaDaSemana("2026-12-19")).toBe(6);
    const agora = new Date("2026-12-14T10:00:00Z");
    const manha = vagaDe({ dia: "2026-12-19", turno: "manha", config: CONFIG, agora });
    const tarde = vagaDe({ dia: "2026-12-19", turno: "tarde", config: CONFIG, agora });
    expect(manha).toMatchObject({ bloqueio: null, livres: 20 });
    expect(tarde).toMatchObject({ bloqueio: null, livres: 20 });
  });

  it("antes de 16/12/2026 o sabado a tarde nunca sai nas proximas vagas, mesmo com tudo vazio", () => {
    const vagas = proximasVagas({ config: CONFIG, agora: QUARTA_7H, ocupacoes: new Map(), quantas: 30 });
    expect(vagas.some((v) => diaDaSemana(v.dia) === 6 && v.turno === "tarde")).toBe(false);
    expect(vagas.some((v) => diaDaSemana(v.dia) === 6 && v.turno === "manha")).toBe(true);
  });

  it("dia nao atendido ganha do lotado — a recusa tem que explicar a causa certa", () => {
    const v = vagaDe({ dia: "2026-09-13", turno: "manha", config: CONFIG, ocupacao: ocupada(20), agora: QUARTA_7H });
    expect(v.bloqueio).toBe("dia_nao_atendido");
  });

  it("as 7h a manha de hoje ainda cabe; as 7h05 com 2h de antecedencia, nao", () => {
    // Manha comeca 8h. Faltando 60 min, a antecedencia de 120 min barra.
    const cedo = vagaDe({ dia: QUARTA, turno: "manha", config: CONFIG, agora: new Date("2026-09-10T08:30:00.000Z") });
    expect(cedo.bloqueio).toBeNull(); // 05:30 BR, faltam 2h30

    const emcima = vagaDe({ dia: QUARTA, turno: "manha", config: CONFIG, agora: QUARTA_7H });
    expect(emcima.bloqueio).toBe("antecedencia"); // 07:00 BR, falta 1h

    // A tarde do mesmo dia continua valendo.
    const tarde = vagaDe({ dia: QUARTA, turno: "tarde", config: CONFIG, agora: QUARTA_7H });
    expect(tarde.bloqueio).toBeNull();
  });

  it("teto regional barra com vaga global sobrando", () => {
    const config = { ...CONFIG, tetoRegiao: 5 };
    const v = vagaDe({
      dia: "2026-09-11",
      turno: "manha",
      config,
      ocupacao: ocupada(8, 5), // 8 no turno, 5 delas no mesmo bairro
      agora: QUARTA_7H,
    });
    expect(v.bloqueio).toBe("regiao");
    expect(v.ocupadas).toBe(8); // ainda ha 12 vagas no turno — so nao AQUI
  });

  it("sem regiao na consulta o teto regional nao opina", () => {
    const config = { ...CONFIG, tetoRegiao: 1 };
    const v = vagaDe({ dia: "2026-09-11", turno: "manha", config, ocupacao: ocupada(8), agora: QUARTA_7H });
    expect(v.bloqueio).toBeNull();
  });
});

describe("proximasVagas — o que o cliente chega a ouvir", () => {
  it("dia cheio some da oferta e a proxima data assume", () => {
    const ocupacoes = new Map<string, Ocupacao>([
      [chaveJanela("2026-09-11", "manha"), ocupada(20)],
      [chaveJanela("2026-09-11", "tarde"), ocupada(20)],
    ]);
    const vagas = proximasVagas({ agora: QUARTA_7H, config: CONFIG, ocupacoes, quantas: 3 });

    // 10/09 manha caiu por antecedencia; 10/09 tarde vale; 11/09 lotou os dois;
    // 12/09 (sabado) so tem a manha. 13/09 e domingo e nao entra; 14/09 assume.
    expect(vagas.map((v) => `${v.dia} ${v.turno}`)).toEqual([
      "2026-09-10 tarde",
      "2026-09-12 manha",
      "2026-09-14 manha",
    ]);
  });

  it("nunca devolve janela bloqueada — e o contrato inteiro desta funcao", () => {
    const vagas = proximasVagas({ agora: QUARTA_7H, config: CONFIG, ocupacoes: new Map(), quantas: 50 });
    expect(vagas.every((v) => v.bloqueio === null && v.livres > 0)).toBe(true);
    expect(vagas.some((v) => diaDaSemana(v.dia) === 0)).toBe(false);
  });
});

describe("montarGrade — a aba Painel da planilha", () => {
  it("cobre o intervalo inteiro com dois turnos por dia", () => {
    const grade = montarGrade({
      de: "2026-09-10",
      ate: "2026-09-12",
      config: CONFIG,
      ocupacoes: new Map(),
      agora: QUARTA_7H,
    });
    expect(grade).toHaveLength(6);
    expect(grade[0]).toMatchObject({ dia: "2026-09-10", turno: "manha" });
    expect(grade[5]).toMatchObject({ dia: "2026-09-12", turno: "tarde" });
  });

  it("separa instalacao de reparo mas soma no mesmo teto", () => {
    const ocupacoes = new Map<string, Ocupacao>([
      [chaveJanela("2026-09-11", "manha"), { total: 20, instalacao: 12, reparo: 8, regiao: null }],
    ]);
    const [manha] = montarGrade({
      de: "2026-09-11",
      ate: "2026-09-11",
      config: CONFIG,
      ocupacoes,
      agora: QUARTA_7H,
    });
    // Os tecnicos atendem os dois tipos — 12+8 lota o turno, como na planilha.
    expect(manha).toMatchObject({ instalacao: 12, reparo: 8, ocupadas: 20, bloqueio: "lotado" });
  });
});

describe("teto do DIA — o outro limite", () => {
  const COM_TETO_DIA = { ...CONFIG, vagasDia: 30 };

  it("dia cheio bloqueia os DOIS turnos, mesmo com turno vazio", () => {
    // 30 de 30 no dia, todas na manhã: a tarde está vazia e mesmo assim fecha.
    const v = vagaDe({
      dia: "2026-09-11",
      turno: "tarde",
      config: COM_TETO_DIA,
      ocupacao: ocupada(0),
      ocupadasDia: 30,
      agora: QUARTA_7H,
    });
    expect(v.bloqueio).toBe("dia_lotado");
  });

  it("'dia lotado' ganha de 'lotado' — a recusa tem que mandar trocar de DATA", () => {
    // Dizer "turno lotado" mandaria a atendente tentar o outro turno do mesmo
    // dia, que também não tem.
    const v = vagaDe({
      dia: "2026-09-11",
      turno: "manha",
      config: COM_TETO_DIA,
      ocupacao: ocupada(20),
      ocupadasDia: 30,
      agora: QUARTA_7H,
    });
    expect(v.bloqueio).toBe("dia_lotado");
  });

  it("as vagas anunciadas são o MENOR dos dois limites", () => {
    /*
     * 28 de 30 no dia, manhã vazia. Sem cruzar os limites a tela anunciaria
     * "20 livres" e a 3ª marcação seria recusada depois de a atendente já ter
     * oferecido as vinte.
     */
    const v = vagaDe({
      dia: "2026-09-11",
      turno: "manha",
      config: COM_TETO_DIA,
      ocupacao: ocupada(0),
      ocupadasDia: 28,
      agora: QUARTA_7H,
    });
    expect(v).toMatchObject({ livres: 2, bloqueio: null });
  });

  it("sem teto diário nada muda — o limite do dia vira a soma dos turnos", () => {
    const v = vagaDe({
      dia: "2026-09-11",
      turno: "manha",
      config: CONFIG,
      ocupacao: ocupada(0),
      ocupadasDia: 999,
      agora: QUARTA_7H,
    });
    expect(v).toMatchObject({ livres: 20, bloqueio: null });
  });

  it("montarGrade soma os dois turnos do dia sozinha", () => {
    const ocupacoes = new Map<string, Ocupacao>([
      [chaveJanela("2026-09-11", "manha"), ocupada(16)],
      [chaveJanela("2026-09-11", "tarde"), ocupada(14)],
    ]);
    const grade = montarGrade({
      de: "2026-09-11",
      ate: "2026-09-11",
      config: COM_TETO_DIA,
      ocupacoes,
      agora: QUARTA_7H,
    });
    // 16+14 = 30 = o teto. Nenhum dos dois turnos está cheio sozinho.
    expect(grade.map((v) => v.bloqueio)).toEqual(["dia_lotado", "dia_lotado"]);
    expect(grade[0]!.ocupadasDia).toBe(30);
  });

  it("proximasVagas pula o dia cheio e vai pro seguinte", () => {
    const ocupacoes = new Map<string, Ocupacao>([
      [chaveJanela("2026-09-11", "manha"), ocupada(30)],
    ]);
    const vagas = proximasVagas({ agora: QUARTA_7H, config: COM_TETO_DIA, ocupacoes, quantas: 2 });
    expect(vagas.some((v) => v.dia === "2026-09-11")).toBe(false);
  });
});

describe("feriados e exceções de calendário", () => {
  const excecao = (dia: string, atende: boolean, motivo: string): Map<string, ExcecaoAgendaDto> =>
    new Map([[dia, { dia, atende, motivo }]]);

  it("Natal fecha mesmo caindo em dia útil e com a agenda vazia", () => {
    // 2026-12-25 é sexta — um dia atendido, sem nenhuma marcação.
    expect(diaDaSemana("2026-12-25")).toBe(5);
    const v = vagaDe({ dia: "2026-12-25", turno: "manha", config: CONFIG, agora: QUARTA_7H });
    expect(v).toMatchObject({ bloqueio: "feriado", motivoBloqueio: "Natal", livres: 0 });
  });

  it("o motivo chega na grade — dia que some sem explicação vira chamado interno", () => {
    const [manha] = montarGrade({
      de: "2026-06-04", // Corpus Christi de 2026
      ate: "2026-06-04",
      config: CONFIG,
      ocupacoes: new Map(),
      agora: QUARTA_7H,
    });
    expect(manha!.motivoBloqueio).toBe("Corpus Christi");
  });

  it("exceção cadastrada fecha um dia útil comum", () => {
    const v = vagaDe({
      dia: "2026-09-11",
      turno: "manha",
      config: CONFIG,
      excecao: excecao("2026-09-11", false, "Padroeira da cidade").get("2026-09-11"),
      agora: QUARTA_7H,
    });
    expect(v).toMatchObject({ bloqueio: "feriado", motivoBloqueio: "Padroeira da cidade" });
  });

  it("exceção com atende:true ABRE um domingo", () => {
    // 2026-09-13 é domingo, que `diasAtendidos` não cobre.
    const v = vagaDe({
      dia: "2026-09-13",
      turno: "manha",
      config: CONFIG,
      excecao: excecao("2026-09-13", true, "Mutirão").get("2026-09-13"),
      agora: QUARTA_7H,
    });
    expect(v).toMatchObject({ bloqueio: null, livres: 20 });
  });

  it("mutirao cadastrado com `atende: true` abre tambem a tarde de sabado", () => {
    const v = vagaDe({
      dia: "2026-09-12",
      turno: "tarde",
      config: CONFIG,
      agora: QUARTA_7H,
      excecao: excecao("2026-09-12", true, "Mutirão").get("2026-09-12"),
    });
    expect(v.bloqueio).toBeNull();
  });

  it("exceção com atende:true ganha até do feriado nacional", () => {
    /*
     * É o override humano: quem cadastrou sabe que a equipe vai trabalhar
     * naquele feriado, e nenhuma regra automática deve poder desfazer isso.
     */
    const v = vagaDe({
      dia: "2026-12-25",
      turno: "manha",
      config: CONFIG,
      excecao: excecao("2026-12-25", true, "Plantão de Natal").get("2026-12-25"),
      agora: QUARTA_7H,
    });
    expect(v.bloqueio).toBeNull();
  });

  it("mesmo liberado na mão, o turno lotado continua lotado", () => {
    // A exceção decide o CALENDÁRIO, não a capacidade da equipe.
    const v = vagaDe({
      dia: "2026-12-25",
      turno: "manha",
      config: CONFIG,
      ocupacao: ocupada(20),
      excecao: excecao("2026-12-25", true, "Plantão").get("2026-12-25"),
      agora: QUARTA_7H,
    });
    expect(v.bloqueio).toBe("lotado");
  });

  it("proximasVagas nunca oferece um feriado", () => {
    const vagas = proximasVagas({
      agora: new Date("2026-12-22T10:00:00.000Z"),
      config: { ...CONFIG, horizonteDias: 10 },
      ocupacoes: new Map(),
      quantas: 40,
    });
    expect(vagas.some((v) => v.dia === "2026-12-25")).toBe(false);
    // E os dias em volta continuam sendo oferecidos.
    expect(vagas.some((v) => v.dia === "2026-12-24")).toBe(true);
  });

  it("feriado municipal fecha apenas o municipio cadastrado e mantem Natal aberta", () => {
    const excecoes = new Map<string, ExcecaoAgendaDto[]>([
      [
        "2026-12-08",
        [
          {
            dia: "2026-12-08",
            atende: false,
            motivo: "Padroeira de Macaíba",
            abrangencia: "municipal",
            municipio: "Macaíba",
          },
        ],
      ],
    ]);
    const agora = new Date("2026-12-08T10:00:00.000Z"); // 07:00 BRT
    const macaiba = proximasVagas({
      agora,
      config: CONFIG,
      ocupacoes: new Map(),
      excecoes,
      regiao: "Campo da Mangueira, Macaíba",
      quantas: 4,
    });
    expect(macaiba.some((v) => v.dia === "2026-12-08")).toBe(false);
    expect(macaiba[0]?.dia).toBe("2026-12-09");

    const natal = proximasVagas({
      agora,
      config: CONFIG,
      ocupacoes: new Map(),
      excecoes,
      regiao: "Natal_ZO",
      quantas: 4,
    });
    expect(natal.some((v) => v.dia === "2026-12-08")).toBe(true);
  });

  it("feriado estadual fecha todas as cidades", () => {
    const excecoes = new Map<string, ExcecaoAgendaDto[]>([
      [
        "2027-10-03",
        [
          {
            dia: "2027-10-03",
            atende: false,
            motivo: "Mártires de Cunhaú e Uruaçu",
            abrangencia: "estadual",
            municipio: null,
          },
        ],
      ],
    ]);
    const agora = new Date("2027-10-01T10:00:00.000Z");
    const natal = proximasVagas({
      agora,
      config: { ...CONFIG, diasAtendidos: [0, 1, 2, 3, 4, 5, 6] },
      ocupacoes: new Map(),
      excecoes,
      regiao: "Natal",
      quantas: 10,
    });
    expect(natal.some((v) => v.dia === "2027-10-03")).toBe(false);
  });

  it("proximosFeriados lista nacionais calculados e municipais/estaduais sem repetir dia aberto", () => {
    const excecoes = new Map<string, ExcecaoAgendaDto[]>([
      [
        "2026-12-08",
        [
          {
            dia: "2026-12-08",
            atende: false,
            motivo: "Padroeira de Macaíba",
            abrangencia: "municipal",
            municipio: "Macaíba",
          },
        ],
      ],
      [
        "2026-12-25",
        [
          {
            dia: "2026-12-25",
            atende: true,
            motivo: "Plantão especial",
            abrangencia: "nacional",
            municipio: null,
          },
        ],
      ],
    ]);
    const lista = proximosFeriados({ de: "2026-12-08", dias: 20, excecoes });
    expect(lista).toEqual([
      {
        dia: "2026-12-08",
        motivo: "Padroeira de Macaíba",
        abrangencia: "municipal",
        municipio: "Macaíba",
      },
    ]);

    const natalSemPlantao = proximosFeriados({
      de: "2026-12-24",
      dias: 2,
      excecoes: new Map(),
    });
    expect(natalSemPlantao).toEqual([
      { dia: "2026-12-25", motivo: "Natal", abrangencia: "nacional", municipio: null },
    ]);
  });
});

describe("podeClienteRemarcar — as regras do autoatendimento", () => {
  const base = { hoje: "2026-09-10", max: 2 };

  it("primeira remarcação, visita amanhã: pode", () => {
    expect(podeClienteRemarcar({ ...base, atual: { dia: "2026-09-11", remarcacoesCliente: 0 } })).toBeNull();
  });

  it("na segunda ainda pode; na terceira, não", () => {
    expect(podeClienteRemarcar({ ...base, atual: { dia: "2026-09-11", remarcacoesCliente: 1 } })).toBeNull();
    const r = podeClienteRemarcar({ ...base, atual: { dia: "2026-09-11", remarcacoesCliente: 2 } });
    expect(r?.motivo).toBe("max_remarcacoes");
  });

  it("no DIA da visita não remarca mais — o técnico já saiu com a rota", () => {
    const r = podeClienteRemarcar({ ...base, atual: { dia: "2026-09-10", remarcacoesCliente: 0 } });
    expect(r?.motivo).toBe("tarde_demais");
  });

  it("visita que já passou também é tarde demais", () => {
    const r = podeClienteRemarcar({ ...base, atual: { dia: "2026-09-08", remarcacoesCliente: 0 } });
    expect(r?.motivo).toBe("tarde_demais");
  });

  it("sem visita marcada, a recusa diz isso — não 'você já remarcou demais'", () => {
    // A explicação errada faria o cliente discutir um limite que ele não usou.
    expect(podeClienteRemarcar({ ...base, atual: null })?.motivo).toBe("sem_marcacao");
  });

  it("o teto vem da configuração, não do código", () => {
    expect(podeClienteRemarcar({ ...base, max: 5, atual: { dia: "2026-09-11", remarcacoesCliente: 3 } })).toBeNull();
    expect(podeClienteRemarcar({ ...base, max: 0, atual: { dia: "2026-09-11", remarcacoesCliente: 0 } })?.motivo).toBe(
      "max_remarcacoes",
    );
  });

  it("a recusa é 409 — é regra de negócio, não erro do sistema", () => {
    expect(podeClienteRemarcar({ ...base, atual: null })?.status).toBe(409);
  });
});

describe("resumirMarcacoes — quem esta marcando", () => {
  it("soma por funcionario, separa cancelada de marcada e ordena pelo que esta de pe", () => {
    const r = resumirMarcacoes([
      { marcadoPor: "maria@isp.com", origem: "isphub", status: "marcado", total: 7 },
      { marcadoPor: "maria@isp.com", origem: "isphub", status: "cancelado", total: 2 },
      { marcadoPor: "joao@isp.com", origem: "isphub", status: "marcado", total: 9 },
      { marcadoPor: null, origem: "atendai_ia", status: "marcado", total: 4 },
    ]);
    expect(r.map((x) => [x.marcadoPor, x.marcadas, x.canceladas])).toEqual([
      ["joao@isp.com", 9, 0],
      ["maria@isp.com", 7, 2],
      ["atendai_ia", 4, 0],
    ]);
  });

  it("sem nome, a origem responde — o bot aparece como 'atendai_ia', nao como vazio", () => {
    const [bot] = resumirMarcacoes([{ marcadoPor: "  ", origem: "atendai_ia", status: "marcado", total: 1 }]);
    expect(bot.marcadoPor).toBe("atendai_ia");
  });
});

describe("capacidade pela escala", () => {
  const PELA_ESCALA: AgendaConfigDto = { ...CONFIG, vagasManha: 15, vagasTarde: 15, vagasPorTecnico: 5 };

  it("capacidadeDerivada: min(fixa, escalados x por tecnico); sem escala ou sem config, vale a fixa", () => {
    expect(capacidadeDerivada(15, 2, 5)).toBe(10);
    expect(capacidadeDerivada(15, 4, 5)).toBe(15); // nunca acima da fixa
    expect(capacidadeDerivada(15, null, 5)).toBe(15); // dia sem escala cadastrada
    expect(capacidadeDerivada(15, 2, null)).toBe(15); // modo fixo
    expect(capacidadeDerivada(15, 0, 5)).toBe(0);
  });

  it("vagaDe com 2 escalados oferece 10 e anuncia os tecnicos; sem escala no dia, 15 e nulo", () => {
    const com = vagaDe({ dia: QUARTA, turno: "tarde", config: PELA_ESCALA, escalados: 2, agora: QUARTA_7H });
    expect(com).toMatchObject({ capacidade: 10, livres: 10, tecnicosEscalados: 2, bloqueio: null });
    const sem = vagaDe({ dia: QUARTA, turno: "tarde", config: PELA_ESCALA, agora: QUARTA_7H });
    expect(sem).toMatchObject({ capacidade: 15, tecnicosEscalados: null });
  });

  it("escala existe e ninguem no turno: bloqueio 'sem_equipe', nao 'lotado'", () => {
    const v = vagaDe({ dia: QUARTA, turno: "tarde", config: PELA_ESCALA, escalados: 0, agora: QUARTA_7H });
    expect(v.bloqueio).toBe("sem_equipe");
    expect(v.livres).toBe(0);
  });

  it("montarGrade passa a escala por janela: so os dias com entrada no mapa mudam", () => {
    const escalados = new Map([[chaveJanela("2026-09-11", "manha"), 1], [chaveJanela("2026-09-11", "tarde"), 0]]);
    const g = montarGrade({ de: "2026-09-11", ate: "2026-09-12", config: PELA_ESCALA, ocupacoes: new Map(), escalados, agora: QUARTA_7H });
    const porChave = new Map(g.map((v) => [`${v.dia}|${v.turno}`, v]));
    expect(porChave.get("2026-09-11|manha")).toMatchObject({ capacidade: 5, tecnicosEscalados: 1 });
    expect(porChave.get("2026-09-11|tarde")).toMatchObject({ bloqueio: "sem_equipe" });
    expect(porChave.get("2026-09-12|manha")).toMatchObject({ capacidade: 15, tecnicosEscalados: null });
  });
});

describe("planejarRedistribuicao — quem assume as paradas de quem faltou", () => {
  it("cada parada vai pra quem tem menos carga, e o teto por tecnico segura", () => {
    const plano = planejarRedistribuicao({
      paradas: ["p1", "p2", "p3", "p4"],
      candidatos: [
        { tecnicoId: "ana", carga: 2 },
        { tecnicoId: "bia", carga: 0 },
      ],
      tetoPorTecnico: 3,
    });
    // bia 0->1->2->3 recebe tres; ana (2) recebe uma e bate no teto 3; nada sobra.
    expect(plano.atribuicoes.map((a) => a.tecnicoId)).toEqual(["bia", "bia", "ana", "bia"]);
    expect(plano.semDestino).toEqual([]);
  });

  it("sem candidato com vaga, a parada vai pra 'sem destino' (remarcar)", () => {
    const plano = planejarRedistribuicao({ paradas: ["p1", "p2"], candidatos: [{ tecnicoId: "ana", carga: 3 }], tetoPorTecnico: 3 });
    expect(plano.atribuicoes).toEqual([]);
    expect(plano.semDestino).toEqual(["p1", "p2"]);
  });

  it("sem teto, tudo cai em quem tem menos, alternando", () => {
    const plano = planejarRedistribuicao({ paradas: ["p1", "p2", "p3"], candidatos: [{ tecnicoId: "a", carga: 0 }, { tecnicoId: "b", carga: 0 }], tetoPorTecnico: null });
    expect(plano.atribuicoes.map((a) => a.tecnicoId)).toEqual(["a", "b", "a"]);
  });
});

describe("domingo de manha (decisao de 23/10/2026)", () => {
  // 2026-09-13 e domingo; com o domingo em `diasAtendidos`.
  const DOMINGO = "2026-09-13";
  const config = { ...CONFIG, diasAtendidos: [0, 1, 2, 3, 4, 5, 6], vagasDomingo: 4 };

  it("a manha abre com o teto proprio do domingo (4), nao o do turno (20)", () => {
    const v = vagaDe({ dia: DOMINGO, turno: "manha", config, agora: QUARTA_7H });
    expect(v).toMatchObject({ bloqueio: null, capacidade: 4, livres: 4 });
  });

  it("a 5a visita do domingo e recusada por lotacao", () => {
    expect(vagaDe({ dia: DOMINGO, turno: "manha", config, ocupacao: ocupada(4), agora: QUARTA_7H })).toMatchObject({ bloqueio: "lotado", livres: 0 });
  });

  it("a tarde de domingo nao existe, igual a do sabado", () => {
    expect(vagaDe({ dia: DOMINGO, turno: "tarde", config, agora: QUARTA_7H })).toMatchObject({ bloqueio: "turno_nao_atendido" });
  });

  it("sem vagasDomingo, o domingo usa o teto normal do turno", () => {
    expect(vagaDe({ dia: DOMINGO, turno: "manha", config: { ...config, vagasDomingo: null }, agora: QUARTA_7H }).capacidade).toBe(20);
  });

  it("o teto do domingo nao vaza para os outros dias", () => {
    expect(vagaDe({ dia: QUARTA, turno: "tarde", config, agora: QUARTA_7H }).capacidade).toBe(20);
  });
});

describe("segunda a sabado o dia todo, domingo fechado (decisao de 13/12/2026)", () => {
  // A config que a migracao 20261214T000000_agenda_domingo_fechado grava.
  const config = { ...CONFIG, vagasManha: 15, vagasTarde: 15, vagasDia: 30, diasAtendidos: [1, 2, 3, 4, 5, 6] };
  const SABADO = "2026-12-19";
  const DOMINGO = "2026-12-20";
  const SEGUNDA = "2026-12-21";
  const AGORA = new Date("2026-12-14T10:00:00.000Z"); // segunda 14/12, 07:00 em Natal

  it("domingo nao abre turno nenhum", () => {
    expect(diaDaSemana(DOMINGO)).toBe(0);
    for (const turno of ["manha", "tarde"] as const) {
      expect(vagaDe({ dia: DOMINGO, turno, config, agora: AGORA })).toMatchObject({ bloqueio: "dia_nao_atendido", livres: 0 });
    }
  });

  it("sabado abre manha e tarde com 15 cada", () => {
    expect(diaDaSemana(SABADO)).toBe(6);
    expect(vagaDe({ dia: SABADO, turno: "manha", config, agora: AGORA })).toMatchObject({ bloqueio: null, livres: 15 });
    expect(vagaDe({ dia: SABADO, turno: "tarde", config, agora: AGORA })).toMatchObject({ bloqueio: null, livres: 15 });
  });

  it("a 16a da manha e recusada; o dia fecha na 30a", () => {
    expect(vagaDe({ dia: SEGUNDA, turno: "manha", config, ocupacao: ocupada(15), agora: AGORA })).toMatchObject({ bloqueio: "lotado" });
    expect(vagaDe({ dia: SEGUNDA, turno: "tarde", config, ocupacao: ocupada(15), ocupadasDia: 30, agora: AGORA })).toMatchObject({ bloqueio: "dia_lotado" });
  });

  it("a grade pula o domingo", () => {
    const vagas = proximasVagas({ config, ocupacoes: new Map(), agora: AGORA, quantas: 20 });
    expect(vagas.some((v) => diaDaSemana(v.dia) === 0)).toBe(false);
    expect(vagas.some((v) => v.dia === SABADO && v.turno === "tarde")).toBe(true);
  });
});

describe("inicioDoDiaBr", () => {
  it("o dia comeca as 03:00 UTC (00:00 em Natal)", () => {
    expect(inicioDoDiaBr("2026-12-14").toISOString()).toBe("2026-12-14T03:00:00.000Z");
    expect(diaBrDe(inicioDoDiaBr("2026-12-14"))).toBe("2026-12-14");
    expect(diaBrDe(new Date(inicioDoDiaBr("2026-12-14").getTime() - 1))).toBe("2026-12-13");
  });
});
