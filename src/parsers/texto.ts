/**
 * Normalizacao de descricao e impressao digital de lancamento.
 *
 * "PAG FORNECEDOR ACME LTDA 12/03" e "Pagamento Fornecedor ACME Ltda." sao o
 * mesmo lancamento para um humano e strings completamente diferentes para o
 * banco. A normalizacao aproxima os dois casos ANTES do fuzzy: quanto mais
 * ruido sair aqui, menos o algoritmo de similaridade precisa adivinhar.
 *
 * O resultado e materializado em coluna (`descricaoNormalizada`) porque
 * normalizar em tempo de query impediria o uso de indice.
 */
import { createHash } from "node:crypto";

import type { Origem } from "./tipos.js";

/**
 * Palavras que aparecem em quase todo extrato e nao distinguem nada.
 * Sair delas melhora o fuzzy; manter uma so ja empurra o score de dois
 * lancamentos nao relacionados para cima.
 */
const RUIDO = new Set([
  "de",
  "da",
  "do",
  "das",
  "dos",
  "e",
  "em",
  "para",
  "por",
  "com",
  "ltda",
  "me",
  "epp",
  "sa",
  "eireli",
  "cia",
  "ref",
  "referente",
]);

/** Limite da coluna `descricaoNormalizada` no schema. */
const MAX_DESCRICAO = 500;

/**
 * Minuscula, sem acento, sem pontuacao, sem ruido, espaco unico.
 *
 * A remocao de acento usa NFD + corte da faixa de diacriticos: "TRANSFERÊNCIA"
 * e "TRANSFERENCIA" precisam colidir, senao o mesmo lancamento digitado com e
 * sem acento vira divergencia.
 */
export function normalizarDescricao(bruta: string): string {
  const semAcento = bruta
    .normalize("NFD")
    // Faixa dos diacriticos combinantes, escrita por escape: caractere
    // combinante literal no fonte e invisivel e some no primeiro reencode.
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

  const palavras = semAcento
    // Pontuacao vira espaco (nao some): "acme/ltda" sao duas palavras.
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((palavra) => palavra !== "" && !RUIDO.has(palavra));

  return palavras.join(" ").slice(0, MAX_DESCRICAO);
}

/**
 * Impressao digital do lancamento, usada para DETECTAR duplicata.
 *
 * Entra origem, data, valor e descricao normalizada. Nao entra o id do banco:
 * duplicata frequentemente vem com FITID diferente, e considerar o id faria
 * toda duplicata parecer lancamento distinto.
 *
 * O campo NAO e unique no banco de proposito - duplicata e um resultado do
 * relatorio e precisa existir como linha para poder ser reportada.
 */
export function hashDeDeduplicacao(
  origem: Origem,
  data: Date,
  valor: string,
  descricaoNormalizada: string,
): string {
  const dia = data.toISOString().slice(0, 10);

  return createHash("sha256")
    .update(`${origem}|${dia}|${valor}|${descricaoNormalizada}`, "utf8")
    .digest("hex");
}

/**
 * Similaridade 0..1 entre duas descricoes ja normalizadas.
 *
 * Combina duas medidas porque cada uma falha sozinha:
 *
 *  - Jaccard de palavras pega reordenacao ("acme pagamento" x "pagamento acme")
 *    mas ignora erro de digitacao dentro da palavra.
 *  - Levenshtein normalizado pega o erro de digitacao mas despenca quando a
 *    ordem muda.
 *
 * O maior dos dois evita que um caso legitimo seja reprovado pela medida que
 * nao serve para ele.
 */
export function similaridade(a: string, b: string): number {
  if (a === b) return 1;
  if (a === "" || b === "") return 0;

  return Math.max(jaccardDePalavras(a, b), levenshteinNormalizado(a, b));
}

function jaccardDePalavras(a: string, b: string): number {
  const conjuntoA = new Set(a.split(" "));
  const conjuntoB = new Set(b.split(" "));

  let intersecao = 0;
  for (const palavra of conjuntoA) {
    if (conjuntoB.has(palavra)) intersecao += 1;
  }

  const uniao = conjuntoA.size + conjuntoB.size - intersecao;

  return uniao === 0 ? 0 : intersecao / uniao;
}

/**
 * Levenshtein com duas linhas de matriz (O(min) de memoria).
 *
 * A matriz completa seria O(n*m): com descricao de 500 caracteres e milhares de
 * pares comparados, isso vira megabytes por conciliacao sem necessidade.
 */
function levenshteinNormalizado(a: string, b: string): number {
  const maior = Math.max(a.length, b.length);
  if (maior === 0) return 1;

  let anterior = Array.from({ length: b.length + 1 }, (_, indice) => indice);
  let atual = new Array<number>(b.length + 1).fill(0);

  for (let i = 1; i <= a.length; i += 1) {
    atual[0] = i;

    for (let j = 1; j <= b.length; j += 1) {
      const custo = a[i - 1] === b[j - 1] ? 0 : 1;

      atual[j] = Math.min(
        (atual[j - 1] ?? 0) + 1,
        (anterior[j] ?? 0) + 1,
        (anterior[j - 1] ?? 0) + custo,
      );
    }

    [anterior, atual] = [atual, anterior];
  }

  const distancia = anterior[b.length] ?? maior;

  return 1 - distancia / maior;
}
