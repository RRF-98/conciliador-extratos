/**
 * Cliente Prisma da aplicacao.
 *
 * Conecta com DATABASE_URL, que aponta para o role de RUNTIME (`conciliador_app`,
 * sem DDL). A conexao de migration usa outro role e vive em prisma.config.ts -
 * esta variavel nunca deve receber a URL do owner.
 *
 * No Prisma 7 a URL entra pelo driver adapter, nao pelo schema.
 *
 * O client e criado sob demanda, nao no carregamento do modulo: importar este
 * arquivo nao pode, por si so, validar configuracao nem abrir pool de conexao.
 * Import com efeito colateral quebra teste e ferramenta de CLI que so precisava
 * dos tipos.
 */
import { PrismaPg } from "@prisma/adapter-pg";

import { ehProducao, env } from "../config/env.js";
import { PrismaClient } from "../generated/prisma/client.js";

/** Teto de conexoes do pool. Postgres default aceita 100 no total. */
const MAX_CONEXOES = 10;
/** Derruba conexao ociosa para nao segurar slot do servidor. */
const IDLE_TIMEOUT_MS = 30_000;
/** Falha rapido se o banco nao aceitar conexao, em vez de pendurar a request. */
const CONNECTION_TIMEOUT_MS = 5_000;

function criarClient(): PrismaClient {
  const adapter = new PrismaPg({
    connectionString: env().DATABASE_URL,
    max: MAX_CONEXOES,
    idleTimeoutMillis: IDLE_TIMEOUT_MS,
    connectionTimeoutMillis: CONNECTION_TIMEOUT_MS,
  });

  return new PrismaClient({
    adapter,
    // `query` fica de fora inclusive em dev: o log de query carrega os parametros,
    // e parametro aqui inclui e-mail, hash de sessao e valor de lancamento.
    log: ["warn", "error"],
  });
}

/**
 * Em dev com hot reload, cada recarga criaria um PrismaClient novo e o pool de
 * conexoes do Postgres estoura. Reaproveitar via globalThis evita isso.
 */
const globalPrisma = globalThis as unknown as { prisma?: PrismaClient };

let instancia: PrismaClient | undefined;

/** Client compartilhado. Cria na primeira chamada. */
export function getPrisma(): PrismaClient {
  instancia ??= globalPrisma.prisma ?? criarClient();

  if (!ehProducao()) {
    globalPrisma.prisma = instancia;
  }

  return instancia;
}

/** Fecha o pool. Chamar no shutdown para nao deixar conexao pendurada. */
export async function desconectarPrisma(): Promise<void> {
  if (instancia === undefined) return;

  await instancia.$disconnect();
  instancia = undefined;
  delete globalPrisma.prisma;
}
