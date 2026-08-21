/**
 * Registro de parsers - o ponto plugavel do sistema.
 *
 * O md original pedia "um sistema interno em que o desenvolvedor possa
 * adicionar ou remover a API de cada banco". A variacao real entre bancos nao
 * esta em API (que nao existe sem Open Finance) e sim no LAYOUT do arquivo
 * exportado. E aqui que ela e absorvida: acrescentar suporte a um banco novo e
 * registrar um parser (ou so um apelido de coluna em `colunas.ts`), sem tocar
 * no motor de conciliacao.
 *
 * A ordem importa: o mais especifico primeiro. CSV reconhece quase qualquer
 * texto com separador, entao vai por ultimo para nao sequestrar um OFX.
 */
import { parserCsv } from "./csv.js";
import { parserOfx } from "./ofx.js";
import { ErroDeArquivo, type LimitesParse, type Parser, type ResultadoParse } from "./tipos.js";
import { parserXlsx } from "./xlsx.js";

const PARSERS: readonly Parser[] = [parserXlsx, parserOfx, parserCsv];

/** Formatos suportados, para a mensagem de erro e para a tela. */
export const formatosSuportados = (): string[] => PARSERS.map((parser) => parser.nome);

/**
 * Escolhe o parser pelo CONTEUDO do arquivo.
 *
 * Extensao entra na decisao apenas como desempate (o XLSX exige as duas
 * coisas). Confiar no `.csv` do nome seria confiar em quem envia: um binario
 * renomeado passaria para dentro do parser.
 */
export function escolherParser(conteudo: Buffer, nomeArquivo: string): Parser {
  const escolhido = PARSERS.find((parser) => parser.reconhece(conteudo, nomeArquivo));

  if (escolhido === undefined) {
    throw new ErroDeArquivo(
      `formato nao reconhecido. Aceitos: ${formatosSuportados().join(", ")}`,
    );
  }

  return escolhido;
}

/** Le o arquivo com o parser adequado. */
export async function analisarArquivo(
  conteudo: Buffer,
  nomeArquivo: string,
  limites: LimitesParse,
): Promise<ResultadoParse> {
  if (conteudo.length === 0) throw new ErroDeArquivo("arquivo vazio");

  return escolherParser(conteudo, nomeArquivo).analisar(conteudo, limites);
}
