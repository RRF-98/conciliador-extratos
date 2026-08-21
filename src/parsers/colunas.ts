/**
 * Mapeamento de coluna por nome de cabecalho.
 *
 * Vale para CSV e XLSX: os dois chegam aqui como matriz de texto. Cada banco
 * (e cada planilha de controle feita a mao) nomeia a coluna do seu jeito -
 * "Data", "Data Lancamento", "DT_MOV"; "Valor", "Vlr", "Amount". A lista de
 * apelidos e o ponto de extensao: banco novo com nome esquisito e uma linha
 * aqui, nao um parser novo.
 *
 * O casamento e feito sobre o cabecalho normalizado (sem acento, minusculo),
 * comparando por igualdade e depois por prefixo - "data lancamento" casa com
 * "data" sem casar com "data de vencimento" antes de tentar o exato.
 */
import { ErroDeArquivo } from "./tipos.js";

export interface MapaDeColunas {
  data: number;
  descricao: number;
  /** Coluna unica de valor com sinal. Exclusivo com credito/debito. */
  valor?: number | undefined;
  /** Layout de duas colunas: entrada e saida separadas. */
  credito?: number | undefined;
  debito?: number | undefined;
  documento?: number | undefined;
}

const APELIDOS = {
  data: ["data", "data lancamento", "data movimento", "dt", "dt mov", "date", "data da compra"],
  descricao: [
    "descricao",
    "historico",
    "lancamento",
    "memo",
    "detalhe",
    "description",
    "estabelecimento",
    "titulo",
  ],
  valor: ["valor", "vlr", "amount", "valor r$", "montante", "valor lancamento"],
  credito: ["credito", "entrada", "receita", "credit"],
  debito: ["debito", "saida", "despesa", "debit"],
  documento: ["documento", "doc", "numero documento", "id", "identificador", "fitid"],
} as const;

export function normalizarCabecalho(texto: string): string {
  return texto
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9$ ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function acharColuna(cabecalhos: string[], apelidos: readonly string[]): number | undefined {
  const exato = cabecalhos.findIndex((cabecalho) => apelidos.includes(cabecalho));
  if (exato !== -1) return exato;

  const porPrefixo = cabecalhos.findIndex((cabecalho) =>
    apelidos.some((apelido) => cabecalho.startsWith(apelido)),
  );

  return porPrefixo === -1 ? undefined : porPrefixo;
}

/**
 * Monta o mapa a partir da linha de cabecalho.
 *
 * Falha alto quando nao acha data, descricao ou valor: seguir com coluna
 * adivinhada produziria conciliacao errada em silencio, que e o pior desfecho
 * possivel para este sistema.
 */
export function mapearColunas(linhaCabecalho: string[]): MapaDeColunas {
  const cabecalhos = linhaCabecalho.map(normalizarCabecalho);

  const data = acharColuna(cabecalhos, APELIDOS.data);
  const descricao = acharColuna(cabecalhos, APELIDOS.descricao);
  const valor = acharColuna(cabecalhos, APELIDOS.valor);
  const credito = acharColuna(cabecalhos, APELIDOS.credito);
  const debito = acharColuna(cabecalhos, APELIDOS.debito);

  if (data === undefined) {
    throw new ErroDeArquivo(
      `nao encontrei a coluna de data. Cabecalhos lidos: ${cabecalhos.join(", ") || "(vazio)"}`,
    );
  }

  if (descricao === undefined) {
    throw new ErroDeArquivo(
      `nao encontrei a coluna de descricao/historico. Cabecalhos lidos: ${cabecalhos.join(", ")}`,
    );
  }

  if (valor === undefined && credito === undefined && debito === undefined) {
    throw new ErroDeArquivo(
      `nao encontrei coluna de valor (nem credito/debito). Cabecalhos lidos: ${cabecalhos.join(", ")}`,
    );
  }

  return {
    data,
    descricao,
    valor,
    credito,
    debito,
    documento: acharColuna(cabecalhos, APELIDOS.documento),
  };
}

/**
 * Existe cabecalho nesta linha?
 *
 * Extrato costuma trazer duas ou tres linhas de titulo antes da tabela. A
 * heuristica: a linha e cabecalho se der para achar data E (valor ou
 * credito/debito) nela.
 */
export function pareceCabecalho(linha: string[]): boolean {
  const cabecalhos = linha.map(normalizarCabecalho);

  const temData = acharColuna(cabecalhos, APELIDOS.data) !== undefined;
  const temValor =
    acharColuna(cabecalhos, APELIDOS.valor) !== undefined ||
    acharColuna(cabecalhos, APELIDOS.credito) !== undefined ||
    acharColuna(cabecalhos, APELIDOS.debito) !== undefined;

  return temData && temValor;
}
