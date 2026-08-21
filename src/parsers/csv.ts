/**
 * Parser de CSV de extrato e de planilha de controle.
 *
 * Escrito no projeto por dois motivos concretos:
 *
 *  1. CSV de banco brasileiro raramente e RFC 4180 puro - vem com `;` como
 *     separador, linhas de titulo antes da tabela, rodape de saldo depois dela
 *     e valor no formato `1.234,56`. Biblioteca generica engasga ou, pior,
 *     aceita e produz numero errado.
 *  2. Uma dependencia a menos no caminho por onde entra arquivo de terceiro.
 *
 * Suporta aspas com escape duplo (`"ele disse ""oi"""`), CRLF e LF.
 */
import { mapearColunas, pareceCabecalho, type MapaDeColunas } from "./colunas.js";
import {
  ErroDeArquivo,
  type LancamentoBruto,
  type LimitesParse,
  type Parser,
  type ResultadoParse,
} from "./tipos.js";
import { normalizarData, normalizarValor, paraCentavos } from "./valores.js";

/** Candidatos a separador, na ordem em que sao testados. */
const SEPARADORES = [";", ",", "\t", "|"] as const;
/** Linhas do inicio do arquivo em que ainda se procura o cabecalho. */
const MAX_LINHAS_ATE_CABECALHO = 25;
const MAX_DESCRICAO = 500;

/**
 * Escolhe o separador pela contagem na amostra.
 *
 * Contar so na primeira linha erra quando o titulo do relatorio nao tem
 * separador nenhum; por isso a amostra e das primeiras linhas nao vazias.
 */
export function detectarSeparador(texto: string): string {
  const amostra = texto.split(/\r?\n/).filter((linha) => linha.trim() !== "").slice(0, 10);

  let escolhido: string = SEPARADORES[0];
  let melhorContagem = -1;

  for (const separador of SEPARADORES) {
    const contagem = amostra.reduce(
      (total, linha) => total + linha.split(separador).length - 1,
      0,
    );

    if (contagem > melhorContagem) {
      melhorContagem = contagem;
      escolhido = separador;
    }
  }

  return escolhido;
}

/** Divide o texto em matriz, respeitando aspas. */
export function dividirCsv(texto: string, separador: string): string[][] {
  const linhas: string[][] = [];
  let campos: string[] = [];
  let campo = "";
  let dentroDeAspas = false;

  for (let i = 0; i < texto.length; i += 1) {
    const caractere = texto[i];

    if (dentroDeAspas) {
      if (caractere === '"') {
        // Aspa dupla dentro de campo entre aspas representa uma aspa literal.
        if (texto[i + 1] === '"') {
          campo += '"';
          i += 1;
        } else {
          dentroDeAspas = false;
        }
      } else {
        campo += caractere;
      }

      continue;
    }

    if (caractere === '"') {
      dentroDeAspas = true;
    } else if (caractere === separador) {
      campos.push(campo);
      campo = "";
    } else if (caractere === "\n") {
      campos.push(campo);
      linhas.push(campos);
      campos = [];
      campo = "";
    } else if (caractere !== "\r") {
      campo += caractere;
    }
  }

  if (campo !== "" || campos.length > 0) {
    campos.push(campo);
    linhas.push(campos);
  }

  return linhas;
}

/**
 * Texto do arquivo. Sem BOM e com fallback para latin1.
 *
 * Excel brasileiro salva CSV em windows-1252; lido como UTF-8, todo acento
 * vira U+FFFD e a descricao normalizada muda - o que estraga o matching.
 */
function decodificar(conteudo: Buffer): string {
  const comoUtf8 = conteudo.toString("utf8");

  // U+FFFD e o sinal de que a decodificacao UTF-8 falhou em algum byte.
  const texto = comoUtf8.includes("\uFFFD") ? conteudo.toString("latin1") : comoUtf8;

  return texto.charCodeAt(0) === 0xfe_ff ? texto.slice(1) : texto;
}

/** Resolve o valor da linha, seja coluna unica ou par credito/debito. */
function valorDaLinha(linha: string[], mapa: MapaDeColunas): string {
  if (mapa.valor !== undefined) {
    const bruto = linha[mapa.valor]?.trim() ?? "";
    if (bruto !== "") return normalizarValor(bruto);
  }

  const credito = mapa.credito === undefined ? "" : (linha[mapa.credito]?.trim() ?? "");
  const debito = mapa.debito === undefined ? "" : (linha[mapa.debito]?.trim() ?? "");

  if (credito !== "" && paraCentavos(normalizarValor(credito)) !== 0) {
    // Coluna de credito guarda o modulo; o sinal vem da coluna, nao do texto.
    return normalizarValor(credito.replace("-", ""));
  }

  if (debito !== "" && paraCentavos(normalizarValor(debito)) !== 0) {
    const modulo = normalizarValor(debito.replace("-", ""));
    return modulo.startsWith("-") ? modulo : `-${modulo}`;
  }

  throw new ErroDeArquivo("linha sem valor");
}

export const parserCsv: Parser = {
  nome: "CSV / texto delimitado",
  formato: "CSV",

  reconhece(conteudo: Buffer, nomeArquivo: string): boolean {
    // Byte nulo denuncia binario: CSV e texto, e tentar parsear binario aqui so
    // produziria lixo com aparencia de dado.
    if (conteudo.includes(0)) return false;

    const extensao = nomeArquivo.toLowerCase();

    return (
      extensao.endsWith(".csv") ||
      extensao.endsWith(".txt") ||
      SEPARADORES.some((separador) => conteudo.subarray(0, 4096).includes(separador))
    );
  },

  async analisar(conteudo: Buffer, limites: LimitesParse): Promise<ResultadoParse> {
    const texto = decodificar(conteudo);
    const separador = detectarSeparador(texto);

    // O numero da linha e capturado ANTES de descartar as vazias: e ele que o
    // usuario vai procurar no arquivo dele, entao precisa ser o numero real.
    const matriz = dividirCsv(texto, separador)
      .map((campos, indice) => ({ numero: indice + 1, campos }))
      .filter((linha) => linha.campos.some((celula) => celula.trim() !== ""));

    if (matriz.length === 0) throw new ErroDeArquivo("arquivo CSV vazio");

    const indiceCabecalho = matriz
      .slice(0, MAX_LINHAS_ATE_CABECALHO)
      .findIndex((linha) => pareceCabecalho(linha.campos));

    if (indiceCabecalho === -1) {
      throw new ErroDeArquivo(
        "nao encontrei a linha de cabecalho (precisa ter coluna de data e de valor)",
      );
    }

    const mapa = mapearColunas(matriz[indiceCabecalho]?.campos ?? []);
    const lancamentos: LancamentoBruto[] = [];
    const avisos: string[] = [];

    for (let i = indiceCabecalho + 1; i < matriz.length; i += 1) {
      if (lancamentos.length >= limites.maxLinhas) {
        avisos.push(`arquivo truncado no limite de ${limites.maxLinhas} lancamentos`);
        break;
      }

      const registro = matriz[i];
      if (registro === undefined) continue;

      const linha = registro.campos;
      const numeroLinha = registro.numero;

      try {
        const dataBruta = linha[mapa.data]?.trim() ?? "";
        if (dataBruta === "") continue;

        const descricao = (linha[mapa.descricao] ?? "").trim();

        lancamentos.push({
          data: normalizarData(dataBruta),
          valor: valorDaLinha(linha, mapa),
          descricao: (descricao === "" ? "sem descricao" : descricao).slice(0, MAX_DESCRICAO),
          linhaOrigem: numeroLinha,
          idExterno:
            mapa.documento === undefined
              ? undefined
              : (linha[mapa.documento]?.trim().slice(0, 120) ?? undefined),
        });
      } catch (erro: unknown) {
        // Rodape de saldo e linha de total caem aqui: viram aviso, nao erro
        // fatal. Abortar o arquivo inteiro por causa do rodape seria pior.
        const motivo = erro instanceof Error ? erro.message : String(erro);
        avisos.push(`linha ${numeroLinha} ignorada: ${motivo}`);
      }
    }

    if (lancamentos.length === 0) {
      throw new ErroDeArquivo("nenhuma linha de lancamento valida encontrada no CSV");
    }

    return { formato: "CSV", lancamentos, avisos };
  },
};
