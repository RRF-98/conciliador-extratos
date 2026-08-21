/**
 * Parser de planilha XLSX - o formato em que a maioria das planilhas de
 * controle de micro-empresa vive.
 *
 * XLSX e um ZIP com XML dentro. Duas consequencias de seguranca tratadas aqui:
 *
 *  1. **Zip bomb**: arquivo de 50 KB pode descompactar para gigabytes. O teto
 *     de bytes do upload e sobre o arquivo COMPACTADO e nao protege disso; por
 *     isso a leitura tambem para no teto de linhas.
 *  2. **Formula**: celula pode conter `=WEBSERVICE(...)`. Aqui a formula nunca
 *     e avaliada - le-se o resultado em cache ou o texto. Na exportacao existe
 *     o cuidado inverso (ver export/xlsx.ts).
 */
import ExcelJS from "exceljs";

import { mapearColunas, pareceCabecalho, type MapaDeColunas } from "./colunas.js";
import {
  ErroDeArquivo,
  type LancamentoBruto,
  type LimitesParse,
  type Parser,
  type ResultadoParse,
} from "./tipos.js";
import { normalizarDataDeCelula, normalizarValor, paraCentavos } from "./valores.js";

/** Assinatura de arquivo ZIP - todo XLSX comeca com ela. */
const MAGIC_ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
const MAX_LINHAS_ATE_CABECALHO = 25;
const MAX_DESCRICAO = 500;

/**
 * Texto de uma celula, qualquer que seja a forma interna.
 *
 * O exceljs devolve objeto para formula, hyperlink e rich text. Fazer
 * `String(celula.value)` nesses casos produz "[object Object]" - e a coluna
 * inteira viraria lixo sem ninguem perceber.
 */
function textoDaCelula(valor: ExcelJS.CellValue): string {
  if (valor === null || valor === undefined) return "";
  if (valor instanceof Date) return valor.toISOString();
  if (typeof valor === "object") {
    if ("richText" in valor) return valor.richText.map((pedaco) => pedaco.text).join("");
    // Formula: usa o resultado em cache. A formula em si NUNCA e avaliada.
    if ("result" in valor) return valor.result === undefined ? "" : String(valor.result);
    if ("text" in valor) return String(valor.text);
    if ("error" in valor) return "";
  }

  return String(valor);
}

/** Valor bruto preservado, para a data poder chegar como Date ou serial. */
function valorCruDaCelula(valor: ExcelJS.CellValue): unknown {
  if (valor !== null && typeof valor === "object" && "result" in valor) return valor.result;

  return valor;
}

function valorDaLinha(celulas: ExcelJS.CellValue[], mapa: MapaDeColunas): string {
  if (mapa.valor !== undefined) {
    const bruto = textoDaCelula(celulas[mapa.valor]).trim();
    if (bruto !== "") return normalizarValor(bruto);
  }

  const credito = mapa.credito === undefined ? "" : textoDaCelula(celulas[mapa.credito]).trim();
  const debito = mapa.debito === undefined ? "" : textoDaCelula(celulas[mapa.debito]).trim();

  if (credito !== "" && paraCentavos(normalizarValor(credito)) !== 0) {
    return normalizarValor(credito.replace("-", ""));
  }

  if (debito !== "" && paraCentavos(normalizarValor(debito)) !== 0) {
    const modulo = normalizarValor(debito.replace("-", ""));
    return modulo.startsWith("-") ? modulo : `-${modulo}`;
  }

  throw new ErroDeArquivo("linha sem valor");
}

interface LinhaPlanilha {
  /** Numero real da linha na planilha, para o usuario localizar a divergencia. */
  numero: number;
  celulas: ExcelJS.CellValue[];
}

/** Linhas da primeira planilha, com o numero de linha preservado. */
function lerMatriz(planilha: ExcelJS.Worksheet, maxLinhas: number): LinhaPlanilha[] {
  const matriz: LinhaPlanilha[] = [];

  planilha.eachRow({ includeEmpty: false }, (linha) => {
    // O teto de linhas tambem e a barreira contra zip bomb: parar de acumular
    // e o que impede a planilha "pequena" de virar gigabytes em memoria.
    if (matriz.length >= maxLinhas + MAX_LINHAS_ATE_CABECALHO) return;

    const celulas: ExcelJS.CellValue[] = [];

    // `values` do exceljs e 1-based com um buraco no indice 0.
    const valores = linha.values as ExcelJS.CellValue[];
    for (let coluna = 1; coluna < valores.length; coluna += 1) {
      celulas.push(valores[coluna] ?? null);
    }

    matriz.push({ numero: linha.number, celulas });
  });

  return matriz;
}

export const parserXlsx: Parser = {
  nome: "Planilha XLSX",
  formato: "XLSX",

  reconhece(conteudo: Buffer, nomeArquivo: string): boolean {
    // Magic bytes, nao extensao: `.xlsx` no nome nao prova nada.
    return (
      conteudo.subarray(0, MAGIC_ZIP.length).equals(MAGIC_ZIP) &&
      nomeArquivo.toLowerCase().endsWith(".xlsx")
    );
  },

  async analisar(conteudo: Buffer, limites: LimitesParse): Promise<ResultadoParse> {
    const pasta = new ExcelJS.Workbook();

    try {
      // O `Buffer` do @types/node 26 e generico sobre o ArrayBuffer de origem e
      // nao unifica com o `Buffer` que os tipos do exceljs declaram. Em runtime
      // e o mesmo objeto; a conversao existe so para os dois pacotes de tipos
      // conversarem.
      await pasta.xlsx.load(conteudo as unknown as Parameters<typeof pasta.xlsx.load>[0]);
    } catch (erro: unknown) {
      const motivo = erro instanceof Error ? erro.message : String(erro);
      throw new ErroDeArquivo(`nao consegui abrir a planilha: ${motivo}`);
    }

    const planilha = pasta.worksheets[0];
    if (planilha === undefined) throw new ErroDeArquivo("planilha sem abas");

    const matriz = lerMatriz(planilha, limites.maxLinhas);

    const indiceCabecalho = matriz
      .slice(0, MAX_LINHAS_ATE_CABECALHO)
      .findIndex((linha) => pareceCabecalho(linha.celulas.map((celula) => textoDaCelula(celula))));

    if (indiceCabecalho === -1) {
      throw new ErroDeArquivo(
        "nao encontrei a linha de cabecalho (precisa ter coluna de data e de valor)",
      );
    }

    const mapa = mapearColunas(
      (matriz[indiceCabecalho]?.celulas ?? []).map((celula) => textoDaCelula(celula)),
    );

    const lancamentos: LancamentoBruto[] = [];
    const avisos: string[] = [];

    for (let i = indiceCabecalho + 1; i < matriz.length; i += 1) {
      if (lancamentos.length >= limites.maxLinhas) {
        avisos.push(`planilha truncada no limite de ${limites.maxLinhas} lancamentos`);
        break;
      }

      const registro = matriz[i];
      if (registro === undefined) continue;

      const celulas = registro.celulas;
      const numeroLinha = registro.numero;

      try {
        const dataCrua = valorCruDaCelula(celulas[mapa.data]);
        if (dataCrua === null || dataCrua === undefined || String(dataCrua).trim() === "") continue;

        const descricao = textoDaCelula(celulas[mapa.descricao]).trim();

        lancamentos.push({
          data: normalizarDataDeCelula(dataCrua),
          valor: valorDaLinha(celulas, mapa),
          descricao: (descricao === "" ? "sem descricao" : descricao).slice(0, MAX_DESCRICAO),
          linhaOrigem: numeroLinha,
          idExterno:
            mapa.documento === undefined
              ? undefined
              : textoDaCelula(celulas[mapa.documento]).trim().slice(0, 120) || undefined,
        });
      } catch (erro: unknown) {
        const motivo = erro instanceof Error ? erro.message : String(erro);
        avisos.push(`linha ${numeroLinha} ignorada: ${motivo}`);
      }
    }

    if (lancamentos.length === 0) {
      throw new ErroDeArquivo("nenhuma linha de lancamento valida encontrada na planilha");
    }

    return { formato: "XLSX", lancamentos, avisos };
  },
};
