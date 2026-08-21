/**
 * Geracao e comparacao de credencial opaca (sessao, verificacao de e-mail,
 * reset de senha, codigo de recuperacao).
 *
 * Duas regras que valem para todas elas:
 *
 * 1. O valor em claro sai do CSPRNG (`randomBytes`) e vive so no cookie ou no
 *    link do e-mail. No banco vai o SHA-256 - dump vazado nao entrega sessao.
 *    SHA-256 aqui basta (diferente de senha): a entrada ja tem 256 bits de
 *    entropia, entao nao existe dicionario a ser tentado.
 *
 * 2. Comparacao em tempo constante. `===` em string sai no primeiro byte
 *    diferente e vaza o prefixo correto por timing.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/** 32 bytes = 256 bits de entropia. */
const BYTES_TOKEN = 32;
/** Codigo de recuperacao: 10 bytes -> 16 caracteres base32. */
const BYTES_CODIGO_RECUPERACAO = 10;
/** Quantidade de codigos entregues ao ativar o 2FA. */
export const QTD_CODIGOS_RECUPERACAO = 10;

const ALFABETO_BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Token opaco em base64url (seguro para cookie e para URL). */
export function gerarTokenOpaco(): string {
  return randomBytes(BYTES_TOKEN).toString("base64url");
}

/** SHA-256 hex do token. E isto - e so isto - que vai para o banco. */
export function hashDeToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Comparacao constant-time de dois valores hex/ASCII de mesmo dominio. */
export function iguaisEmTempoConstante(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");

  // timingSafeEqual exige mesmo tamanho. Comparar o tamanho antes vaza apenas o
  // comprimento, que nao e segredo em nenhum dos usos deste modulo.
  if (bufA.length !== bufB.length) return false;

  return timingSafeEqual(bufA, bufB);
}

/**
 * Codigo de recuperacao legivel: base32 em grupos de 4 (`A1B2-C3D4-...`).
 * Base32 evita o par 0/O e 1/I que o usuario erra ao digitar.
 */
export function gerarCodigoRecuperacao(): string {
  const bytes = randomBytes(BYTES_CODIGO_RECUPERACAO);
  let bits = 0;
  let acumulador = 0;
  let saida = "";

  for (const byte of bytes) {
    acumulador = (acumulador << 8) | byte;
    bits += 8;

    while (bits >= 5) {
      bits -= 5;
      saida += ALFABETO_BASE32.charAt((acumulador >>> bits) & 0b11111);
    }
  }

  if (bits > 0) {
    saida += ALFABETO_BASE32.charAt((acumulador << (5 - bits)) & 0b11111);
  }

  return (saida.match(/.{1,4}/g) ?? [saida]).join("-");
}

/** Normaliza o codigo digitado pelo usuario (maiusculas, sem hifen nem espaco). */
export function normalizarCodigoRecuperacao(codigo: string): string {
  return codigo.toUpperCase().replace(/[^A-Z2-7]/g, "");
}
