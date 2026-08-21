/**
 * Cifragem de coluna sensivel - camada 3.
 *
 * AES-256-GCM (AEAD): confidencialidade + integridade na mesma operacao. GCM foi
 * escolhido em vez de CBC porque CBC sem MAC aceita adulteracao do ciphertext sem
 * que ninguem perceba, e "CBC com MAC feito na mao" e criptografia caseira.
 *
 * Formato do blob persistido:
 *
 *   [ nonce 12 bytes | authTag 16 bytes | ciphertext N bytes ]
 *
 * Tudo em `Bytes` no Postgres. Sem base64 no meio: encoding em coluna cifrada so
 * cresce o dado e cria caminho para erro de charset.
 *
 * REGRA DURA DO GCM: nonce NUNCA se repete com a mesma chave. Repetiu, a cifra
 * quebra e o atacante recupera XOR dos plaintexts. Por isso o nonce e sorteado
 * do CSPRNG a cada operacao e nunca derivado de contador ou de timestamp.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

import { chaveDeCifragem } from "../config/env.js";

const ALGORITMO = "aes-256-gcm";
/** 96 bits: tamanho de nonce recomendado para GCM (evita a re-derivacao interna). */
const TAMANHO_NONCE = 12;
/** Tag de autenticacao de 128 bits - o maximo que o GCM oferece. */
const TAMANHO_TAG = 16;

/** Cifra um valor arbitrario. O retorno ja inclui nonce e tag. */
export function cifrar(claro: Buffer): Buffer {
  const nonce = randomBytes(TAMANHO_NONCE);
  const cipher = createCipheriv(ALGORITMO, chaveDeCifragem(), nonce, {
    authTagLength: TAMANHO_TAG,
  });

  const corpo = Buffer.concat([cipher.update(claro), cipher.final()]);

  return Buffer.concat([nonce, cipher.getAuthTag(), corpo]);
}

/** Cifra texto UTF-8. Atalho para o caso comum. */
export function cifrarTexto(claro: string): Buffer {
  return cifrar(Buffer.from(claro, "utf8"));
}

/**
 * Decifra e verifica a tag. Blob adulterado, chave trocada ou truncamento fazem
 * `final()` lancar - e o erro sobe. Fail closed: nunca devolver plaintext parcial
 * de um blob que nao autenticou.
 */
export function decifrar(blob: Buffer): Buffer {
  if (blob.length < TAMANHO_NONCE + TAMANHO_TAG) {
    throw new Error("blob cifrado menor que o cabecalho - dado corrompido");
  }

  const nonce = blob.subarray(0, TAMANHO_NONCE);
  const tag = blob.subarray(TAMANHO_NONCE, TAMANHO_NONCE + TAMANHO_TAG);
  const corpo = blob.subarray(TAMANHO_NONCE + TAMANHO_TAG);

  const decipher = createDecipheriv(ALGORITMO, chaveDeCifragem(), nonce, {
    authTagLength: TAMANHO_TAG,
  });
  decipher.setAuthTag(tag);

  return Buffer.concat([decipher.update(corpo), decipher.final()]);
}
