/**
 * Parser de OFX 1.x (SGML) e 2.x (XML).
 *
 * NAO usa biblioteca de XML - e essa a defesa contra XXE.
 *
 * O caminho classico seria um parser XML de verdade, e ai a mitigacao vira
 * "lembrar de desligar DTD e entidade externa em toda instanciacao". Aqui a
 * entidade externa simplesmente nao tem quem a processe: o arquivo e varrido
 * como texto marcado, `<!DOCTYPE` e `<!ENTITY` sao recusados na entrada, e
 * nenhuma referencia externa e resolvida em hipotese alguma.
 *
 * De quebra, o mesmo tokenizador atende as duas versoes do formato: OFX 1.x e
 * SGML com tag que nao fecha (`<TRNAMT>-50.00` sem `</TRNAMT>`), o que faria um
 * parser XML estrito recusar o arquivo inteiro.
 */
import { ErroDeArquivo, type LancamentoBruto, type LimitesParse, type Parser, type ResultadoParse } from "./tipos.js";
import { normalizarData, normalizarValor } from "./valores.js";

/** Blocos de transacao. STMTTRN vale para conta corrente e CCSTMTTRN para cartao. */
const REGEX_TRANSACAO = /<(STMTTRN|CCSTMTTRN)>([\s\S]*?)<\/\1>/gi;

/** Marcacoes que so existem para puxar conteudo de fora do arquivo. */
const MARCACOES_PROIBIDAS = [/<!DOCTYPE/i, /<!ENTITY/i, /<\?xml-stylesheet/i];

/** Tamanho maximo de descricao aceito, alinhado com a coluna do banco. */
const MAX_DESCRICAO = 500;

/**
 * Le o valor de uma tag dentro do bloco, tolerando os dois estilos:
 * `<TAG>valor</TAG>` (XML) e `<TAG>valor` ate a proxima tag (SGML).
 */
function valorDaTag(bloco: string, tag: string): string | undefined {
  const regex = new RegExp(`<${tag}>([^<\r\n]*)`, "i");
  const achado = regex.exec(bloco);

  if (achado?.[1] === undefined) return undefined;

  const valor = achado[1].trim();

  return valor === "" ? undefined : valor;
}

/**
 * Desfaz as cinco entidades nomeadas do XML.
 *
 * Lista fechada de propósito: entidade numerica e entidade declarada em DTD
 * ficam de fora, e e exatamente por ai que um XXE entraria.
 */
function decodificarEntidades(texto: string): string {
  return texto
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    // &amp; por ultimo: antes, "&amp;lt;" viraria "<" em vez de "&lt;".
    .replace(/&amp;/gi, "&");
}

/**
 * OFX 1.x costuma vir em windows-1252 (declarado no cabecalho `CHARSET`).
 * Ler tudo como UTF-8 transformaria "TRANSFERÊNCIA" em caractere invalido.
 */
function decodificar(conteudo: Buffer): string {
  const amostra = conteudo.subarray(0, 2048).toString("latin1");
  const declarado = /(?:CHARSET|encoding)\s*[:=]\s*"?([\w-]+)/i.exec(amostra)?.[1]?.toLowerCase();

  const ehLatin =
    declarado === "1252" ||
    declarado === "windows-1252" ||
    declarado === "iso-8859-1" ||
    declarado === "latin1";

  return conteudo.toString(ehLatin ? "latin1" : "utf8");
}

export const parserOfx: Parser = {
  nome: "OFX 1.x (SGML) e 2.x (XML)",
  formato: "OFX",

  reconhece(conteudo: Buffer): boolean {
    const inicio = conteudo.subarray(0, 512).toString("latin1").toUpperCase();

    return inicio.includes("OFXHEADER") || inicio.includes("<OFX>");
  },

  async analisar(conteudo: Buffer, limites: LimitesParse): Promise<ResultadoParse> {
    const texto = decodificar(conteudo);

    for (const proibida of MARCACOES_PROIBIDAS) {
      if (proibida.test(texto)) {
        // Fail closed: OFX legitimo nao precisa de DTD nem de stylesheet.
        throw new ErroDeArquivo(
          "arquivo OFX contem declaracao externa (DOCTYPE/ENTITY) e foi recusado",
        );
      }
    }

    const lancamentos: LancamentoBruto[] = [];
    const avisos: string[] = [];

    // `matchAll` com regex global: cada bloco de transacao vira uma entrada.
    for (const bloco of texto.matchAll(REGEX_TRANSACAO)) {
      if (lancamentos.length >= limites.maxLinhas) {
        avisos.push(`arquivo truncado no limite de ${limites.maxLinhas} lancamentos`);
        break;
      }

      const corpo = bloco[2] ?? "";
      const indice = lancamentos.length + 1;

      const dataBruta = valorDaTag(corpo, "DTPOSTED") ?? valorDaTag(corpo, "DTUSER");
      const valorBruto = valorDaTag(corpo, "TRNAMT");

      if (dataBruta === undefined || valorBruto === undefined) {
        avisos.push(`transacao ${indice} ignorada: falta DTPOSTED ou TRNAMT`);
        continue;
      }

      try {
        const memo = valorDaTag(corpo, "MEMO");
        const nome = valorDaTag(corpo, "NAME");
        const tipo = valorDaTag(corpo, "TRNTYPE");

        // MEMO costuma ser mais descritivo que NAME; TRNTYPE e o ultimo recurso
        // para a linha nao ficar sem descricao nenhuma.
        const descricao = decodificarEntidades(memo ?? nome ?? tipo ?? "sem descricao");

        lancamentos.push({
          data: normalizarData(dataBruta),
          valor: normalizarValor(valorBruto),
          descricao: descricao.slice(0, MAX_DESCRICAO),
          linhaOrigem: indice,
          idExterno: valorDaTag(corpo, "FITID")?.slice(0, 120),
        });
      } catch (erro: unknown) {
        // Uma transacao podre nao invalida o extrato inteiro - vira aviso e o
        // usuario ve no relatorio o que foi descartado.
        const motivo = erro instanceof Error ? erro.message : String(erro);
        avisos.push(`transacao ${indice} ignorada: ${motivo}`);
      }
    }

    if (lancamentos.length === 0) {
      throw new ErroDeArquivo("nenhuma transacao (STMTTRN) encontrada no OFX");
    }

    return { formato: "OFX", lancamentos, avisos };
  },
};
