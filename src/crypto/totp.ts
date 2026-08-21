/**
 * TOTP - RFC 6238 (que e HOTP/RFC 4226 com contador derivado do relogio).
 *
 * Implementado aqui, e nao via dependencia, porque o algoritmo inteiro e
 * "HMAC-SHA1 + truncamento dinamico": nao ha primitiva criptografica escrita a
 * mao, so o uso do `node:crypto`. Uma dependencia a menos no caminho de
 * autenticacao e uma superficie de supply chain a menos.
 *
 * SHA-1 aqui NAO e o mesmo problema de SHA-1 em assinatura: o RFC 6238 usa
 * HMAC-SHA1, e a resistencia a colisao do hash nao entra na seguranca do HMAC.
 * Alem disso, todo autenticador (Google, Aegis, 1Password) so interopera com
 * SHA-1 + 6 digitos + passo de 30s.
 *
 * ANTI-REPLAY nao mora aqui: quem valida precisa registrar o passo consumido,
 * senao um codigo interceptado vale pelos 30 segundos inteiros. Ver
 * `auth/servico.ts`, que grava o passo em `audit_log` e recusa repeticao.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** 20 bytes = 160 bits, o tamanho de segredo que o RFC 4226 recomenda. */
const BYTES_SEGREDO = 20;
/** Passo de 30 segundos - o unico que os autenticadores populares suportam. */
export const PASSO_SEGUNDOS = 30;
const DIGITOS = 6;
const ALFABETO_BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Segredo novo, do CSPRNG. */
export function gerarSegredoTotp(): Buffer {
  return randomBytes(BYTES_SEGREDO);
}

/** Base32 sem padding (RFC 4648) - o encoding que os autenticadores leem. */
export function paraBase32(dados: Buffer): string {
  let bits = 0;
  let acumulador = 0;
  let saida = "";

  for (const byte of dados) {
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

  return saida;
}

/** Passo de tempo atual. Exposto para o anti-replay saber o que gravar. */
export function passoAtual(agoraMs: number = Date.now()): number {
  return Math.floor(agoraMs / 1000 / PASSO_SEGUNDOS);
}

/** Codigo de 6 digitos para um passo especifico. */
export function codigoTotp(segredo: Buffer, passo: number): string {
  // Contador de 8 bytes big-endian. BigInt evita o limite de 32 bits do
  // `writeUInt32BE` - passo negativo ou muito grande truncaria silenciosamente.
  const contador = Buffer.alloc(8);
  contador.writeBigUInt64BE(BigInt(passo));

  const mac = createHmac("sha1", segredo).update(contador).digest();

  // Truncamento dinamico do RFC 4226: o nibble final escolhe o offset.
  const offset = (mac[mac.length - 1] ?? 0) & 0x0f;
  const binario =
    (((mac[offset] ?? 0) & 0x7f) << 24) |
    (((mac[offset + 1] ?? 0) & 0xff) << 16) |
    (((mac[offset + 2] ?? 0) & 0xff) << 8) |
    ((mac[offset + 3] ?? 0) & 0xff);

  return (binario % 10 ** DIGITOS).toString().padStart(DIGITOS, "0");
}

/**
 * Valida o codigo dentro de uma janela de +-`janela` passos (deriva de relogio).
 *
 * Retorna o passo que casou - o chamador PRECISA desse valor para o anti-replay.
 * `null` = codigo invalido.
 *
 * Comparacao em tempo constante, e a janela inteira e percorrida mesmo apos um
 * acerto: sair no primeiro match vaza, por timing, qual passo casou.
 */
export function validarTotp(
  segredo: Buffer,
  codigoInformado: string,
  janela: number,
  agoraMs: number = Date.now(),
): number | null {
  const limpo = codigoInformado.replace(/\D/g, "");
  if (limpo.length !== DIGITOS) return null;

  const informado = Buffer.from(limpo, "utf8");
  const centro = passoAtual(agoraMs);
  let passoValido: number | null = null;

  for (let delta = -janela; delta <= janela; delta += 1) {
    const passo = centro + delta;
    const esperado = Buffer.from(codigoTotp(segredo, passo), "utf8");

    if (timingSafeEqual(esperado, informado) && passoValido === null) {
      passoValido = passo;
    }
  }

  return passoValido;
}

/**
 * URI `otpauth://` para o QR Code do autenticador.
 *
 * CONTEM O SEGREDO EM CLARO. So pode sair pela resposta HTTP da sessao dona da
 * conta, e nunca ir para log, metrica ou trilha de auditoria.
 */
export function uriOtpauth(segredo: Buffer, conta: string, emissor: string): string {
  const rotulo = `${encodeURIComponent(emissor)}:${encodeURIComponent(conta)}`;
  const parametros = new URLSearchParams({
    secret: paraBase32(segredo),
    issuer: emissor,
    algorithm: "SHA1",
    digits: String(DIGITOS),
    period: String(PASSO_SEGUNDOS),
  });

  return `otpauth://totp/${rotulo}?${parametros.toString()}`;
}
