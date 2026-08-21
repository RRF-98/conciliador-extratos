/**
 * Testes dos parsers e das conversoes de valor/data.
 *
 * Aqui mora o risco mais silencioso do sistema: erro de parsing nao lanca
 * excecao, produz numero errado. Por isso os casos cobrem os formatos que os
 * bancos brasileiros realmente usam, e nao apenas o caminho feliz.
 */
import ExcelJS from "exceljs";
import { describe, expect, it } from "vitest";

import { parserCsv, detectarSeparador, dividirCsv } from "./csv.js";
import { mapearColunas } from "./colunas.js";
import { parserOfx } from "./ofx.js";
import { analisarArquivo, escolherParser } from "./registro.js";
import { hashDeDeduplicacao, normalizarDescricao, similaridade } from "./texto.js";
import { ErroDeArquivo } from "./tipos.js";
import { deCentavos, normalizarData, normalizarValor, paraCentavos } from "./valores.js";
import { parserXlsx } from "./xlsx.js";

const LIMITES = { maxLinhas: 1_000 };

const OFX_SGML = `OFXHEADER:100
DATA:OFXSGML
CHARSET:1252

<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
<STMTTRN>
<TRNTYPE>DEBIT
<DTPOSTED>20260210120000[-3:BRT]
<TRNAMT>-1250.90
<FITID>202602100001
<MEMO>PAGAMENTO FORNECEDOR ACME
</STMTTRN>
<STMTTRN>
<TRNTYPE>CREDIT
<DTPOSTED>20260212
<TRNAMT>3400.00
<FITID>202602120002
<MEMO>RECEBIMENTO CLIENTE BETA
</STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

const OFX_XML = `<?xml version="1.0" encoding="UTF-8"?>
<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><BANKTRANLIST>
  <STMTTRN>
    <TRNTYPE>DEBIT</TRNTYPE>
    <DTPOSTED>20260301</DTPOSTED>
    <TRNAMT>-99.90</TRNAMT>
    <FITID>abc-1</FITID>
    <MEMO>ASSINATURA SOFTWARE &amp; SERVICOS</MEMO>
  </STMTTRN>
</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;

const CSV_BANCO = `Extrato da conta 12345-6
Periodo: 01/02/2026 a 28/02/2026

Data;Historico;Documento;Valor
10/02/2026;PAGAMENTO FORNECEDOR ACME;000123;-1.250,90
12/02/2026;RECEBIMENTO CLIENTE BETA;000124;3.400,00
28/02/2026;SALDO DO PERIODO;;
`;

const CSV_CONTROLE_CREDITO_DEBITO = `Data,Descricao,Credito,Debito
10/02/2026,Pagamento fornecedor Acme,,1250.90
12/02/2026,Recebimento cliente Beta,3400.00,
`;

describe("normalizacao de valor", () => {
  const casos: Array<[string, string]> = [
    ["1.234,56", "1234.56"],
    ["1,234.56", "1234.56"],
    ["1234.56", "1234.56"],
    ["1234,5", "1234.50"],
    ["R$ 1.250,90", "1250.90"],
    ["-1.250,90", "-1250.90"],
    ["(1.250,90)", "-1250.90"],
    ["1.250,90 D", "-1250.90"],
    ["1.250,90 C", "1250.90"],
    ["0,00", "0.00"],
    ["-0,00", "0.00"],
    ["1.234", "1234.00"],
    ["12", "12.00"],
  ];

  for (const [entrada, esperado] of casos) {
    it(`${entrada} -> ${esperado}`, () => {
      expect(normalizarValor(entrada)).toBe(esperado);
    });
  }

  it("recusa texto nao numerico em vez de devolver NaN", () => {
    expect(() => normalizarValor("saldo")).toThrow(ErroDeArquivo);
    expect(() => normalizarValor("")).toThrow(ErroDeArquivo);
  });

  it("centavos vao e voltam sem perder precisao", () => {
    expect(paraCentavos("1234.56")).toBe(123_456);
    expect(paraCentavos("-0.01")).toBe(-1);
    expect(deCentavos(-1)).toBe("-0.01");
    expect(deCentavos(123_456)).toBe("1234.56");

    // O caso que motiva usar inteiro: em float, 0.1 + 0.2 !== 0.3.
    expect(deCentavos(paraCentavos("0.10") + paraCentavos("0.20"))).toBe("0.30");
  });
});

describe("normalizacao de data", () => {
  it("le os formatos que aparecem em extrato", () => {
    expect(normalizarData("20260210120000[-3:BRT]").toISOString()).toBe(
      "2026-02-10T00:00:00.000Z",
    );
    expect(normalizarData("2026-02-10").toISOString()).toBe("2026-02-10T00:00:00.000Z");
    expect(normalizarData("10/02/2026").toISOString()).toBe("2026-02-10T00:00:00.000Z");
    expect(normalizarData("10-02-26").toISOString()).toBe("2026-02-10T00:00:00.000Z");
  });

  it("recusa data inexistente em vez de deslizar para o mes seguinte", () => {
    // O Date do JS transformaria 31/02 em 03/03 sem avisar.
    expect(() => normalizarData("31/02/2026")).toThrow(ErroDeArquivo);
  });

  it("recusa formato desconhecido", () => {
    expect(() => normalizarData("fevereiro de 2026")).toThrow(ErroDeArquivo);
  });
});

describe("descricao e deduplicacao", () => {
  it("tira acento, caixa, pontuacao e ruido", () => {
    expect(normalizarDescricao("PAGAMENTO de FORNECEDOR ACME LTDA.")).toBe(
      "pagamento fornecedor acme",
    );
    expect(normalizarDescricao("TRANSFERÊNCIA PIX")).toBe("transferencia pix");
  });

  it("hash muda com origem, data, valor ou descricao", () => {
    const base = hashDeDeduplicacao("BANCO", new Date("2026-02-10T00:00:00Z"), "-10.00", "abc");

    expect(hashDeDeduplicacao("BANCO", new Date("2026-02-10T00:00:00Z"), "-10.00", "abc")).toBe(
      base,
    );
    expect(
      hashDeDeduplicacao("CONTROLE", new Date("2026-02-10T00:00:00Z"), "-10.00", "abc"),
    ).not.toBe(base);
    expect(
      hashDeDeduplicacao("BANCO", new Date("2026-02-11T00:00:00Z"), "-10.00", "abc"),
    ).not.toBe(base);
    expect(hashDeDeduplicacao("BANCO", new Date("2026-02-10T00:00:00Z"), "-10.01", "abc")).not.toBe(
      base,
    );
  });

  it("similaridade reconhece reordenacao e erro de digitacao", () => {
    expect(similaridade("pagamento acme", "acme pagamento")).toBe(1);
    expect(similaridade("pagamento acme", "pagamento acmee")).toBeGreaterThan(0.85);
    expect(similaridade("pagamento acme", "aluguel escritorio")).toBeLessThan(0.5);
  });
});

describe("parser OFX", () => {
  it("le OFX 1.x em SGML, com tag sem fechamento", async () => {
    const resultado = await parserOfx.analisar(Buffer.from(OFX_SGML, "latin1"), LIMITES);

    expect(resultado.lancamentos).toHaveLength(2);
    expect(resultado.lancamentos[0]).toMatchObject({
      valor: "-1250.90",
      descricao: "PAGAMENTO FORNECEDOR ACME",
      idExterno: "202602100001",
    });
    expect(resultado.lancamentos[0]?.data.toISOString()).toBe("2026-02-10T00:00:00.000Z");
    expect(resultado.lancamentos[1]?.valor).toBe("3400.00");
  });

  it("le OFX 2.x em XML e resolve as entidades nomeadas", async () => {
    const resultado = await parserOfx.analisar(Buffer.from(OFX_XML, "utf8"), LIMITES);

    expect(resultado.lancamentos).toHaveLength(1);
    expect(resultado.lancamentos[0]?.descricao).toBe("ASSINATURA SOFTWARE & SERVICOS");
  });

  it("RECUSA arquivo com DOCTYPE (vetor de XXE)", async () => {
    const malicioso = OFX_XML.replace(
      "<OFX>",
      '<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><OFX>',
    );

    await expect(parserOfx.analisar(Buffer.from(malicioso, "utf8"), LIMITES)).rejects.toThrow(
      /declaracao externa/,
    );
  });

  it("respeita o teto de linhas", async () => {
    const resultado = await parserOfx.analisar(Buffer.from(OFX_SGML, "latin1"), { maxLinhas: 1 });

    expect(resultado.lancamentos).toHaveLength(1);
    expect(resultado.avisos.join(" ")).toContain("truncado");
  });
});

describe("parser CSV", () => {
  it("detecta separador e respeita aspas", () => {
    expect(detectarSeparador("a;b;c\n1;2;3")).toBe(";");
    expect(detectarSeparador("a,b,c\n1,2,3")).toBe(",");
    expect(dividirCsv('a;"tem ""aspas"" aqui";c', ";")).toEqual([
      ["a", 'tem "aspas" aqui', "c"],
    ]);
  });

  it("pula titulo, acha o cabecalho e ignora o rodape sem valor", async () => {
    const resultado = await parserCsv.analisar(Buffer.from(CSV_BANCO, "utf8"), LIMITES);

    expect(resultado.lancamentos).toHaveLength(2);
    expect(resultado.lancamentos[0]).toMatchObject({
      valor: "-1250.90",
      idExterno: "000123",
      linhaOrigem: 5,
    });
    // A linha de saldo vira aviso, nao derruba o arquivo inteiro.
    expect(resultado.avisos.join(" ")).toContain("linha 7");
  });

  it("entende layout de colunas separadas de credito e debito", async () => {
    const resultado = await parserCsv.analisar(
      Buffer.from(CSV_CONTROLE_CREDITO_DEBITO, "utf8"),
      LIMITES,
    );

    expect(resultado.lancamentos.map((item) => item.valor)).toEqual(["-1250.90", "3400.00"]);
  });

  it("le CSV salvo em windows-1252 sem estragar o acento", async () => {
    const conteudo = Buffer.from("Data;Historico;Valor\n10/02/2026;TRANSFERÊNCIA;10,00\n", "latin1");
    const resultado = await parserCsv.analisar(conteudo, LIMITES);

    expect(resultado.lancamentos[0]?.descricao).toBe("TRANSFERÊNCIA");
  });

  it("falha alto quando nao acha as colunas obrigatorias", async () => {
    const semColunas = Buffer.from("coluna1;coluna2\nvalor1;valor2\n", "utf8");

    await expect(parserCsv.analisar(semColunas, LIMITES)).rejects.toThrow(/cabecalho/);
  });

  it("mapeia apelidos de coluna de bancos diferentes", () => {
    expect(mapearColunas(["Data Lancamento", "Descricao", "Valor R$"])).toMatchObject({
      data: 0,
      descricao: 1,
      valor: 2,
    });
  });
});

describe("parser XLSX", () => {
  async function planilhaDeTeste(): Promise<Buffer> {
    const pasta = new ExcelJS.Workbook();
    const aba = pasta.addWorksheet("Controle");

    aba.addRow(["Planilha de controle - fevereiro"]);
    aba.addRow(["Data", "Descricao", "Valor"]);
    aba.addRow([new Date(Date.UTC(2026, 1, 10)), "Pagamento fornecedor Acme", -1250.9]);
    aba.addRow(["12/02/2026", "Recebimento cliente Beta", "3.400,00"]);

    return Buffer.from(await pasta.xlsx.writeBuffer());
  }

  it("le data como Date, como texto e valor em formato brasileiro", async () => {
    const resultado = await parserXlsx.analisar(await planilhaDeTeste(), LIMITES);

    expect(resultado.lancamentos).toHaveLength(2);
    expect(resultado.lancamentos[0]?.data.toISOString()).toBe("2026-02-10T00:00:00.000Z");
    expect(resultado.lancamentos[0]?.valor).toBe("-1250.90");
    expect(resultado.lancamentos[1]?.valor).toBe("3400.00");
  });

  it("nao avalia formula: usa o resultado em cache", async () => {
    const pasta = new ExcelJS.Workbook();
    const aba = pasta.addWorksheet("X");
    aba.addRow(["Data", "Descricao", "Valor"]);
    aba.addRow([
      "10/02/2026",
      { formula: 'WEBSERVICE("http://ataque/")', result: "descricao segura" },
      -10,
    ]);

    const conteudo = Buffer.from(await pasta.xlsx.writeBuffer());
    const resultado = await parserXlsx.analisar(conteudo, LIMITES);

    expect(resultado.lancamentos[0]?.descricao).toBe("descricao segura");
  });
});

describe("registro de parsers", () => {
  it("escolhe pelo conteudo, nao pela extensao mentirosa", () => {
    expect(escolherParser(Buffer.from(OFX_SGML, "latin1"), "extrato.csv").formato).toBe("OFX");
    expect(escolherParser(Buffer.from(CSV_BANCO, "utf8"), "extrato.ofx").formato).toBe("CSV");
  });

  it("recusa binario desconhecido", async () => {
    const binario = Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff, 0xfe]);

    await expect(analisarArquivo(binario, "coisa.bin", LIMITES)).rejects.toThrow(
      /formato nao reconhecido/,
    );
  });

  it("recusa arquivo vazio", async () => {
    await expect(analisarArquivo(Buffer.alloc(0), "vazio.csv", LIMITES)).rejects.toThrow(/vazio/);
  });
});
