/**
 * Hash de senha e de codigo de recuperacao.
 *
 * argon2id, parametros do OWASP Password Storage Cheat Sheet (2024): 19 MiB de
 * memoria, 2 iteracoes, paralelismo 1. Memoria alta e o que tira a vantagem do
 * atacante com GPU - iteracao sozinha nao faz isso.
 *
 * SHA-256 com salt NAO serve aqui: e rapido de proposito, e velocidade e
 * exatamente o que o atacante quer no offline cracking.
 */
import { Algorithm, hash, verify } from "@node-rs/argon2";

/** 19 MiB. Unidade da lib e KiB. */
const MEMORIA_KIB = 19_456;
const ITERACOES = 2;
const PARALELISMO = 1;

const OPCOES = {
  algorithm: Algorithm.Argon2id,
  memoryCost: MEMORIA_KIB,
  timeCost: ITERACOES,
  parallelism: PARALELISMO,
} as const;

/**
 * Hash usado como alvo falso quando o e-mail do login nao existe.
 *
 * Sem isso, "usuario inexistente" responde em ~1 ms e "senha errada" em ~50 ms:
 * a diferenca de tempo enumera contas mesmo com a mensagem de erro identica.
 * Calculado uma unica vez, sob demanda.
 */
let hashFalso: string | undefined;

export async function hashDeSenha(senha: string): Promise<string> {
  return hash(senha, OPCOES);
}

/**
 * Confere a senha. Retorna false em hash malformado em vez de lancar:
 * registro corrompido no banco nao pode virar 500 nem, pior, liberar acesso.
 */
export async function conferirSenha(hashArmazenado: string, senha: string): Promise<boolean> {
  try {
    return await verify(hashArmazenado, senha, OPCOES);
  } catch {
    return false;
  }
}

/**
 * Queima o mesmo tempo de CPU de um verify real. Chamar no caminho
 * "usuario nao encontrado" do login.
 */
export async function queimarTempoDeVerificacao(senhaInformada: string): Promise<void> {
  hashFalso ??= await hashDeSenha("senha-alvo-inexistente-para-igualar-timing");
  await conferirSenha(hashFalso, senhaInformada);
}
