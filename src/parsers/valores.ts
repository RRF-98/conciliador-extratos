/**
 * Conversao de texto de arquivo para data e dinheiro.
 *
 * Este e o boundary mais escorregadio do sistema: `1.234,56` e `1,234.56` sao o
 * mesmo numero em paises diferentes, e `01/02/2026` e primeiro de fevereiro
 * aqui e dois de janeiro nos EUA. Errar aqui nao gera excecao - gera
 * conciliacao silenciosamente errada, que e pior.
 *
 * Dinheiro nunca vira `number`. Todo o caminho e string decimal, e a conta de
 * comparacao acontece em centavos inteiros (ver `paraCentavos`).
 */
import { ErroDeArquivo } from "./tipos.js";

/** Casas decimais que o dominio financeiro do projeto usa. */
const CASAS = 2;

/**
 * Normaliza texto monetario para decimal com ponto.
 *
 * Aceita: `1.234,56`, `1,234.56`, `1234.56`, `1234,56`, `R$ 1.234,56`,
 * `-1.234,56`, `(1.234,56)` (parenteses = negativo, convencao contabil),
 * `1.234,56 D` / ` C` (debito/credito, comum em CSV de banco brasileiro).
 */
export function normalizarValor(bruto: string): string {
  let texto = bruto.trim();

  if (texto === "") throw new ErroDeArquivo("valor vazio");

  let negativo = false;

  // Convencao contabil: valor entre parenteses e negativo.
  if (texto.startsWith("(") && texto.endsWith(")")) {
    negativo = true;
    texto = texto.slice(1, -1).trim();
  }

  // Sufixo D/C usado em extrato brasileiro. Precisa sair antes de olhar digito.
  const sufixo = /\s*([DC])$/i.exec(texto);
  if (sufixo !== null) {
    if ((sufixo[1] ?? "").toUpperCase() === "D") negativo = true;
    texto = texto.slice(0, sufixo.index).trim();
  }

  texto = texto.replace(/R\$/gi, "").replace(/\s/g, "");

  if (texto.startsWith("-")) {
    negativo = true;
    texto = texto.slice(1);
  } else if (texto.startsWith("+")) {
    texto = texto.slice(1);
  }

  if (!/^[\d.,]+$/.test(texto)) {
    throw new ErroDeArquivo(`valor nao numerico: ${bruto.slice(0, 32)}`);
  }

  const ultimaVirgula = texto.lastIndexOf(",");
  const ultimoPonto = texto.lastIndexOf(".");

  let inteiro: string;
  let decimal: string;

  if (ultimaVirgula === -1 && ultimoPonto === -1) {
    inteiro = texto;
    decimal = "";
  } else {
    // O separador decimal e o ULTIMO simbolo a aparecer; o outro e milhar.
    // `1.234,56` -> virgula decimal. `1,234.56` -> ponto decimal.
    const posicaoDecimal = Math.max(ultimaVirgula, ultimoPonto);
    const candidatoDecimal = texto.slice(posicaoDecimal + 1);

    // `1.234` com 3 digitos depois do simbolo e separador de milhar, nao
    // decimal de tres casas - dinheiro aqui tem duas.
    if (candidatoDecimal.length === 3 && texto.length > 4) {
      inteiro = texto.replace(/[.,]/g, "");
      decimal = "";
    } else {
      inteiro = texto.slice(0, posicaoDecimal).replace(/[.,]/g, "");
      decimal = candidatoDecimal;
    }
  }

  if (!/^\d*$/.test(inteiro) || !/^\d*$/.test(decimal)) {
    throw new ErroDeArquivo(`valor malformado: ${bruto.slice(0, 32)}`);
  }

  const centavos = (decimal + "00").slice(0, CASAS);
  const parteInteira = inteiro === "" ? "0" : inteiro.replace(/^0+(?=\d)/, "");

  const absoluto = `${parteInteira}.${centavos}`;

  // "-0.00" nao existe: zero negativo confundiria a comparacao e o relatorio.
  if (negativo && Number(absoluto) !== 0) return `-${absoluto}`;

  return absoluto;
}

/**
 * Converte decimal em centavos inteiros.
 *
 * Toda comparacao de valor do motor de matching passa por aqui. Inteiro nao
 * arredonda: 0.1 + 0.2 em float da 0.30000000000000004, e essa diferenca de
 * 1e-17 faria dois lancamentos iguais deixarem de casar.
 */
export function paraCentavos(decimal: string): number {
  const casamento = /^(-?)(\d+)\.(\d{2})$/.exec(decimal);

  if (casamento === null) {
    throw new ErroDeArquivo(`decimal fora do formato esperado: ${decimal}`);
  }

  const sinal = casamento[1] === "-" ? -1 : 1;
  const inteiro = Number(casamento[2]);
  const centavos = Number(casamento[3]);

  return sinal * (inteiro * 100 + centavos);
}

/** Caminho inverso: centavos inteiros para decimal com ponto. */
export function deCentavos(centavos: number): string {
  const sinal = centavos < 0 ? "-" : "";
  const absoluto = Math.abs(Math.trunc(centavos));

  return `${sinal}${Math.floor(absoluto / 100)}.${String(absoluto % 100).padStart(2, "0")}`;
}

/** Data em UTC puro. `Date.UTC` evita o fuso local deslocar o dia. */
function montarData(ano: number, mes: number, dia: number): Date {
  const data = new Date(Date.UTC(ano, mes - 1, dia));

  // Rejeita 31/02: o Date "conserta" para 03/03 em silencio, e o extrato
  // passaria a casar com o dia errado.
  if (
    data.getUTCFullYear() !== ano ||
    data.getUTCMonth() !== mes - 1 ||
    data.getUTCDate() !== dia
  ) {
    throw new ErroDeArquivo(`data inexistente: ${dia}/${mes}/${ano}`);
  }

  return data;
}

/** Ano de dois digitos: 70..99 vira 19xx, 00..69 vira 20xx. */
function expandirAno(ano: number): number {
  if (ano >= 100) return ano;
  return ano >= 70 ? 1900 + ano : 2000 + ano;
}

/**
 * Normaliza data de extrato.
 *
 * Aceita `AAAAMMDD` (OFX), `AAAA-MM-DD` (ISO), `DD/MM/AAAA` e `DD-MM-AAAA`.
 *
 * Formato ambiguo (`03/04/2026`) e lido como **DD/MM** - o publico do projeto e
 * brasileiro. Onde o dia passa de 12 nao ha ambiguidade e o palpite nao entra.
 */
export function normalizarData(bruto: string): Date {
  const texto = bruto.trim();

  if (texto === "") throw new ErroDeArquivo("data vazia");

  // OFX: AAAAMMDD, opcionalmente seguido de hora e fuso (20260215120000[-3:BRT]).
  // O padrao exige 8 digitos COLADOS, entao nem ISO nem dd/mm/aaaa caem aqui -
  // e por isso nao ha checagem extra de separador: o fuso do OFX traz hifen.
  const ofx = /^(\d{4})(\d{2})(\d{2})(?:\d|\[|$)/.exec(texto);
  if (ofx !== null) {
    return montarData(Number(ofx[1]), Number(ofx[2]), Number(ofx[3]));
  }

  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(texto);
  if (iso !== null) {
    return montarData(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  }

  const brasileiro = /^(\d{1,2})[/\-.](\d{1,2})[/\-.](\d{2,4})/.exec(texto);
  if (brasileiro !== null) {
    return montarData(
      expandirAno(Number(brasileiro[3])),
      Number(brasileiro[2]),
      Number(brasileiro[1]),
    );
  }

  throw new ErroDeArquivo(`data em formato desconhecido: ${texto.slice(0, 32)}`);
}

/**
 * Data vinda de celula de planilha, que pode chegar como `Date` (o exceljs ja
 * converte o serial do Excel) ou como texto.
 */
export function normalizarDataDeCelula(valor: unknown): Date {
  if (valor instanceof Date) {
    // O exceljs devolve a data em UTC; descartar a hora deixa o dia estavel.
    return new Date(Date.UTC(valor.getUTCFullYear(), valor.getUTCMonth(), valor.getUTCDate()));
  }

  if (typeof valor === "number") {
    // Serial do Excel: dias desde 30/12/1899. O "bug do ano bissexto de 1900"
    // ja esta embutido nessa epoca de referencia.
    const EPOCA_EXCEL = Date.UTC(1899, 11, 30);
    const MS_POR_DIA = 86_400_000;

    return new Date(EPOCA_EXCEL + Math.round(valor) * MS_POR_DIA);
  }

  return normalizarData(String(valor));
}
