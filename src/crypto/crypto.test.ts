/**
 * Testes das primitivas de credencial.
 *
 * O TOTP e conferido contra os vetores oficiais do RFC 6238 - implementacao
 * propria so vale se bate com o vetor de referencia, nao se "parece certa".
 */
import { describe, expect, it } from "vitest";

import { cifrar, cifrarTexto, decifrar } from "./aead.js";
import { conferirSenha, hashDeSenha } from "./senha.js";
import {
  gerarCodigoRecuperacao,
  gerarTokenOpaco,
  hashDeToken,
  iguaisEmTempoConstante,
  normalizarCodigoRecuperacao,
} from "./tokens.js";
import { PASSO_SEGUNDOS, codigoTotp, paraBase32, uriOtpauth, validarTotp } from "./totp.js";

/** Segredo dos vetores do RFC 6238 (ASCII "12345678901234567890"). */
const SEGREDO_RFC = Buffer.from("12345678901234567890", "utf8");

describe("AES-256-GCM (camada 3)", () => {
  it("decifra o que cifrou", () => {
    const claro = "segredo-totp-qualquer";
    expect(decifrar(cifrarTexto(claro)).toString("utf8")).toBe(claro);
  });

  it("gera nonce diferente a cada operacao", () => {
    const a = cifrarTexto("mesmo texto");
    const b = cifrarTexto("mesmo texto");

    // Nonce repetido em GCM quebra a cifra; ciphertexts identicos denunciariam.
    expect(a.equals(b)).toBe(false);
  });

  it("recusa blob adulterado", () => {
    const blob = cifrarTexto("intacto");
    // Vira um bit do ciphertext (depois do nonce e da tag).
    const posicao = blob.length - 1;
    blob[posicao] = (blob[posicao] ?? 0) ^ 0b1;

    expect(() => decifrar(blob)).toThrow();
  });

  it("recusa blob truncado", () => {
    expect(() => decifrar(Buffer.alloc(4))).toThrow(/menor que o cabecalho/);
  });

  it("recusa tag adulterada", () => {
    const blob = cifrar(Buffer.from([1, 2, 3]));
    blob[13] = (blob[13] ?? 0) ^ 0xff;

    expect(() => decifrar(blob)).toThrow();
  });
});

describe("argon2id", () => {
  it("confere a senha correta e recusa a errada", async () => {
    const hash = await hashDeSenha("senha-de-teste-12!");

    expect(hash.startsWith("$argon2id$")).toBe(true);
    await expect(conferirSenha(hash, "senha-de-teste-12!")).resolves.toBe(true);
    await expect(conferirSenha(hash, "senha-de-teste-12?")).resolves.toBe(false);
  });

  it("gera hashes diferentes para a mesma senha (salt por hash)", async () => {
    const a = await hashDeSenha("mesma-senha-1234!");
    const b = await hashDeSenha("mesma-senha-1234!");

    expect(a).not.toBe(b);
  });

  it("retorna false em hash malformado em vez de lancar", async () => {
    await expect(conferirSenha("nao-e-um-hash", "qualquer")).resolves.toBe(false);
  });
});

describe("tokens opacos", () => {
  it("nao repete token", () => {
    const amostra = new Set(Array.from({ length: 200 }, () => gerarTokenOpaco()));
    expect(amostra.size).toBe(200);
  });

  it("hash e estavel e diferente do valor em claro", () => {
    const token = gerarTokenOpaco();

    expect(hashDeToken(token)).toBe(hashDeToken(token));
    expect(hashDeToken(token)).not.toBe(token);
    expect(hashDeToken(token)).toHaveLength(64);
  });

  it("comparacao constant-time distingue igual de diferente", () => {
    expect(iguaisEmTempoConstante("abc", "abc")).toBe(true);
    expect(iguaisEmTempoConstante("abc", "abd")).toBe(false);
    expect(iguaisEmTempoConstante("abc", "abcd")).toBe(false);
  });

  it("codigo de recuperacao usa base32 agrupado e normaliza de volta", () => {
    const codigo = gerarCodigoRecuperacao();

    expect(codigo).toMatch(/^[A-Z2-7]{4}(-[A-Z2-7]{1,4})+$/);
    expect(normalizarCodigoRecuperacao(codigo.toLowerCase())).toBe(codigo.replace(/-/g, ""));
  });
});

describe("TOTP - vetores do RFC 6238", () => {
  // O RFC publica codigos de 8 digitos; os 6 do padrao sao os ultimos digitos.
  const vetores: Array<{ segundos: number; esperado: string }> = [
    { segundos: 59, esperado: "287082" },
    { segundos: 1_111_111_109, esperado: "081804" },
    { segundos: 1_111_111_111, esperado: "050471" },
    { segundos: 1_234_567_890, esperado: "005924" },
    { segundos: 2_000_000_000, esperado: "279037" },
  ];

  for (const vetor of vetores) {
    it(`T=${vetor.segundos} produz ${vetor.esperado}`, () => {
      const passo = Math.floor(vetor.segundos / PASSO_SEGUNDOS);
      expect(codigoTotp(SEGREDO_RFC, passo)).toBe(vetor.esperado);
    });
  }

  it("base32 bate com o esperado pelo autenticador", () => {
    expect(paraBase32(SEGREDO_RFC)).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  });

  it("valida o codigo do passo atual e devolve o passo", () => {
    const agora = 1_111_111_109_000;
    const passo = Math.floor(agora / 1000 / PASSO_SEGUNDOS);

    expect(validarTotp(SEGREDO_RFC, "081804", 1, agora)).toBe(passo);
  });

  it("aceita deriva de um passo e recusa fora da janela", () => {
    const agora = 1_111_111_109_000;
    const anterior = codigoTotp(SEGREDO_RFC, Math.floor(agora / 1000 / PASSO_SEGUNDOS) - 1);
    const distante = codigoTotp(SEGREDO_RFC, Math.floor(agora / 1000 / PASSO_SEGUNDOS) - 5);

    expect(validarTotp(SEGREDO_RFC, anterior, 1, agora)).not.toBeNull();
    expect(validarTotp(SEGREDO_RFC, distante, 1, agora)).toBeNull();
  });

  it("recusa codigo malformado sem lancar", () => {
    expect(validarTotp(SEGREDO_RFC, "12345", 1)).toBeNull();
    expect(validarTotp(SEGREDO_RFC, "", 1)).toBeNull();
    expect(validarTotp(SEGREDO_RFC, "abcdef", 1)).toBeNull();
  });

  it("monta otpauth com emissor e parametros do padrao", () => {
    const uri = new URL(uriOtpauth(SEGREDO_RFC, "pessoa@exemplo.com", "Conciliador"));

    expect(uri.protocol).toBe("otpauth:");
    expect(uri.searchParams.get("secret")).toBe(paraBase32(SEGREDO_RFC));
    expect(uri.searchParams.get("issuer")).toBe("Conciliador");
    expect(uri.searchParams.get("digits")).toBe("6");
    expect(uri.searchParams.get("period")).toBe("30");
  });
});
