/**
 * Testes do motor de conciliacao.
 *
 * O motor e funcao pura, entao aqui nao ha banco nem HTTP: entra lista, sai
 * resultado. Os casos cobrem os quatro tipos de casamento e - o que importa
 * mais - os casos em que ele NAO pode casar.
 */
import { describe, expect, it } from "vitest";

import { conciliar, type ConfiguracaoMatching, type LancamentoConciliavel } from "./matching.js";
import { hashDeDeduplicacao, normalizarDescricao } from "../parsers/texto.js";

const PADRAO: ConfiguracaoMatching = {
  toleranciaDias: 3,
  toleranciaValorCentavos: 0,
  scoreMinimoFuzzy: 0.82,
};

let sequencia = 0;

function lancamento(
  origem: "BANCO" | "CONTROLE",
  dia: string,
  valor: string,
  descricao: string,
): LancamentoConciliavel {
  sequencia += 1;
  const data = new Date(`${dia}T00:00:00.000Z`);
  const descricaoNormalizada = normalizarDescricao(descricao);

  return {
    // Id estavel e ordenavel: o desempate do motor usa localeCompare.
    id: `id-${String(sequencia).padStart(4, "0")}`,
    origem,
    data,
    valor,
    descricaoNormalizada,
    hashDedup: hashDeDeduplicacao(origem, data, valor, descricaoNormalizada),
  };
}

describe("casamento um para um", () => {
  it("casa mesma data, mesmo valor e mesma descricao como EXATO", () => {
    const resultado = conciliar(
      [
        lancamento("BANCO", "2026-02-10", "-1250.90", "PAGAMENTO FORNECEDOR ACME"),
        lancamento("CONTROLE", "2026-02-10", "-1250.90", "Pagamento fornecedor Acme Ltda"),
      ],
      PADRAO,
    );

    expect(resultado.matches).toHaveLength(1);
    expect(resultado.matches[0]).toMatchObject({ tipo: "EXATO", score: 1, difDias: 0 });
    expect(resultado.somenteBanco).toEqual([]);
    expect(resultado.somenteControle).toEqual([]);
  });

  it("casa dentro da janela de data como TOLERANCIA e registra a diferenca", () => {
    const resultado = conciliar(
      [
        lancamento("BANCO", "2026-02-13", "-500.00", "ALUGUEL ESCRITORIO"),
        lancamento("CONTROLE", "2026-02-10", "-500.00", "Aluguel escritorio"),
      ],
      PADRAO,
    );

    expect(resultado.matches[0]).toMatchObject({ tipo: "TOLERANCIA", difDias: 3 });
  });

  it("NAO casa fora da janela de data", () => {
    const resultado = conciliar(
      [
        lancamento("BANCO", "2026-02-15", "-500.00", "ALUGUEL ESCRITORIO"),
        lancamento("CONTROLE", "2026-02-10", "-500.00", "Aluguel escritorio"),
      ],
      PADRAO,
    );

    expect(resultado.matches).toHaveLength(0);
    expect(resultado.somenteBanco).toHaveLength(1);
    expect(resultado.somenteControle).toHaveLength(1);
  });

  it("NAO casa debito com credito de mesmo valor absoluto", () => {
    const resultado = conciliar(
      [
        lancamento("BANCO", "2026-02-10", "-300.00", "ESTORNO"),
        lancamento("CONTROLE", "2026-02-10", "300.00", "Estorno"),
      ],
      PADRAO,
    );

    expect(resultado.matches).toHaveLength(0);
  });

  it("casa grafia diferente como FUZZY e recusa descricao sem relacao", () => {
    // ~0.77 de similaridade: perto o bastante para ser o mesmo lancamento,
    // longe o bastante para nao passar por descricao equivalente.
    const comFuzzy = conciliar(
      [
        lancamento("BANCO", "2026-02-10", "-89.90", "SUPERMERCADO SAO JORGE"),
        lancamento("CONTROLE", "2026-02-10", "-89.90", "Mercado Sao Jorge"),
      ],
      { ...PADRAO, scoreMinimoFuzzy: 0.6 },
    );

    expect(comFuzzy.matches[0]?.tipo).toBe("FUZZY");

    // Mesmo dia e mesmo centavo com descricao completamente diferente entra
    // como TOLERANCIA - o par e plausivel, mas nao pode ser chamado de exato.
    const semRelacao = conciliar(
      [
        lancamento("BANCO", "2026-02-10", "-89.90", "SUPERMERCADO SAO JORGE"),
        lancamento("CONTROLE", "2026-02-10", "-89.90", "Mensalidade contabilidade"),
      ],
      PADRAO,
    );

    expect(semRelacao.matches[0]?.tipo).toBe("TOLERANCIA");
  });

  it("respeita a tolerancia de valor quando configurada", () => {
    const entrada = [
      lancamento("BANCO", "2026-02-10", "-100.05", "TARIFA"),
      lancamento("CONTROLE", "2026-02-10", "-100.00", "Tarifa"),
    ];

    expect(conciliar(entrada, PADRAO).matches).toHaveLength(0);

    const comFolga = conciliar(entrada, { ...PADRAO, toleranciaValorCentavos: 5 });
    expect(comFolga.matches[0]).toMatchObject({ tipo: "TOLERANCIA", difValorCentavos: -5 });
  });

  it("nao usa o mesmo lancamento em dois matches", () => {
    const resultado = conciliar(
      [
        lancamento("BANCO", "2026-02-10", "-50.00", "TARIFA BANCARIA"),
        lancamento("CONTROLE", "2026-02-10", "-50.00", "Tarifa bancaria"),
        lancamento("CONTROLE", "2026-02-11", "-50.00", "Tarifa bancaria"),
      ],
      PADRAO,
    );

    expect(resultado.matches).toHaveLength(1);
    expect(resultado.somenteControle).toHaveLength(1);
  });
});

describe("duplicados", () => {
  it("marca repetido da mesma origem e nao o trata como divergencia", () => {
    const resultado = conciliar(
      [
        lancamento("BANCO", "2026-02-10", "-75.00", "COMPRA CARTAO"),
        lancamento("BANCO", "2026-02-10", "-75.00", "COMPRA CARTAO"),
        lancamento("CONTROLE", "2026-02-10", "-75.00", "Compra cartao"),
      ],
      PADRAO,
    );

    expect(resultado.duplicados).toHaveLength(1);
    expect(resultado.matches).toHaveLength(1);
    expect(resultado.somenteBanco).toEqual([]);
  });
});

describe("parcelado", () => {
  it("casa tres parcelas do controle com um debito unico do banco", () => {
    const resultado = conciliar(
      [
        lancamento("BANCO", "2026-02-10", "-900.00", "COMPRA LOJA XYZ"),
        lancamento("CONTROLE", "2026-02-10", "-300.00", "Loja XYZ parcela 1/3"),
        lancamento("CONTROLE", "2026-02-11", "-300.00", "Loja XYZ parcela 2/3"),
        lancamento("CONTROLE", "2026-02-12", "-300.00", "Loja XYZ parcela 3/3"),
      ],
      PADRAO,
    );

    expect(resultado.matches).toHaveLength(1);
    expect(resultado.matches[0]).toMatchObject({ tipo: "PARCELADO", difValorCentavos: 0 });
    expect(resultado.matches[0]?.idsControle).toHaveLength(3);
    expect(resultado.somenteBanco).toEqual([]);
    expect(resultado.somenteControle).toEqual([]);
  });

  it("nao inventa combinacao quando a soma nao fecha", () => {
    const resultado = conciliar(
      [
        lancamento("BANCO", "2026-02-10", "-900.00", "COMPRA LOJA XYZ"),
        lancamento("CONTROLE", "2026-02-10", "-300.00", "Loja XYZ parcela 1"),
        lancamento("CONTROLE", "2026-02-11", "-250.00", "Loja XYZ parcela 2"),
      ],
      PADRAO,
    );

    expect(resultado.matches).toHaveLength(0);
    expect(resultado.somenteBanco).toHaveLength(1);
    expect(resultado.somenteControle).toHaveLength(2);
  });

  it("nao agrupa parcela fora da janela de data", () => {
    const resultado = conciliar(
      [
        lancamento("BANCO", "2026-02-10", "-600.00", "COMPRA LOJA XYZ"),
        lancamento("CONTROLE", "2026-02-10", "-300.00", "Loja XYZ 1"),
        lancamento("CONTROLE", "2026-03-10", "-300.00", "Loja XYZ 2"),
      ],
      PADRAO,
    );

    expect(resultado.matches).toHaveLength(0);
  });
});

describe("determinismo", () => {
  it("a mesma entrada produz exatamente o mesmo resultado", () => {
    const montar = (): LancamentoConciliavel[] => {
      sequencia = 0;

      return [
        lancamento("BANCO", "2026-02-10", "-100.00", "PAGAMENTO A"),
        lancamento("BANCO", "2026-02-11", "-100.00", "PAGAMENTO B"),
        lancamento("CONTROLE", "2026-02-10", "-100.00", "Pagamento A"),
        lancamento("CONTROLE", "2026-02-11", "-100.00", "Pagamento B"),
      ];
    };

    const primeira = conciliar(montar(), PADRAO);
    const segunda = conciliar(montar(), PADRAO);

    expect(JSON.stringify(primeira)).toBe(JSON.stringify(segunda));
  });

  it("lista tudo que sobra dos dois lados", () => {
    const resultado = conciliar(
      [
        lancamento("BANCO", "2026-02-10", "-10.00", "TARIFA NAO PREVISTA"),
        lancamento("CONTROLE", "2026-02-10", "-20.00", "Nota fiscal esquecida"),
      ],
      PADRAO,
    );

    expect(resultado.somenteBanco).toHaveLength(1);
    expect(resultado.somenteControle).toHaveLength(1);
    expect(resultado.matches).toHaveLength(0);
  });
});

describe("volume", () => {
  it("concilia 5000 x 5000 lancamentos em tempo util", () => {
    const entrada: LancamentoConciliavel[] = [];
    sequencia = 0;

    for (let i = 0; i < 5_000; i += 1) {
      const dia = `2026-02-${String((i % 28) + 1).padStart(2, "0")}`;
      const valor = `-${(i + 1).toString()}.00`;

      entrada.push(lancamento("BANCO", dia, valor, `PAGAMENTO ${i}`));
      entrada.push(lancamento("CONTROLE", dia, valor, `Pagamento ${i}`));
    }

    const inicio = Date.now();
    const resultado = conciliar(entrada, PADRAO);
    const duracao = Date.now() - inicio;

    expect(resultado.matches.length).toBe(5_000);
    expect(resultado.somenteBanco).toHaveLength(0);

    // Sem o indice por valor isto era O(n*m) - 25 milhoes de comparacoes com
    // Levenshtein no meio, ou seja, minutos de event loop travado.
    expect(duracao).toBeLessThan(5_000);
  });
});
