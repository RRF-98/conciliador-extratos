/**
 * Ponto de entrada.
 *
 * Ordem deliberada: valida a configuracao, confere o banco e so entao abre a
 * porta. Servidor que aceita requisicao antes de saber se o banco responde
 * devolve 500 ao usuario em vez de simplesmente nao subir.
 */
import { env } from "./config/env.js";
import { desconectarPrisma, getPrisma } from "./db/prisma.js";
import { criarServidor } from "./http/servidor.js";

/** Tempo maximo para drenar requisicoes em andamento no desligamento. */
const TIMEOUT_SHUTDOWN_MS = 10_000;

async function conferirBanco(): Promise<void> {
  const prisma = getPrisma();

  const [identidade] = await prisma.$queryRaw<
    Array<{ usuario: string; banco: string; versao: string }>
  >`SELECT current_user AS usuario, current_database() AS banco, version() AS versao`;

  if (identidade === undefined) {
    throw new Error("banco respondeu sem linhas na checagem de identidade");
  }

  console.log(`[boot] conectado como ${identidade.usuario} em ${identidade.banco}`);
  console.log(`[boot] ${identidade.versao.split(",")[0] ?? identidade.versao}`);

  // Camada 2, verificada em runtime: o role da aplicacao NAO pode criar objeto.
  const podeCriar = await prisma.$queryRaw<Array<{ permitido: boolean }>>`
    SELECT has_schema_privilege(current_user, 'public', 'CREATE') AS permitido
  `;

  if (podeCriar[0]?.permitido === true) {
    console.warn(
      "[boot] AVISO: o role de runtime tem CREATE no schema public. " +
        "Rode `npm run db:harden`.",
    );
  } else {
    console.log("[boot] camada 2 ok: runtime sem CREATE no schema");
  }
}

async function main(): Promise<void> {
  const configuracao = env();
  console.log(`[boot] ambiente: ${configuracao.NODE_ENV} | porta: ${configuracao.PORT}`);

  await conferirBanco();

  const app = await criarServidor();

  // Loopback por padrao: expor em 0.0.0.0 e decisao de infraestrutura, nao
  // default de aplicacao.
  await app.listen({ port: configuracao.PORT, host: "127.0.0.1" });

  let desligando = false;

  const desligar = (sinal: string): void => {
    // SIGINT repetido (Ctrl+C impaciente) nao pode disparar duas drenagens.
    if (desligando) return;
    desligando = true;

    console.log(`[shutdown] ${sinal} recebido, drenando...`);

    const prazo = setTimeout(() => {
      console.error("[shutdown] prazo esgotado, encerrando a forca");
      process.exit(1);
    }, TIMEOUT_SHUTDOWN_MS);

    // O timer de prazo nao pode, sozinho, segurar o event loop.
    prazo.unref();

    void app
      .close()
      .then(() => desconectarPrisma())
      .then(() => {
        clearTimeout(prazo);
        console.log("[shutdown] encerrado");
        process.exit(0);
      })
      .catch((erro: unknown) => {
        const motivo = erro instanceof Error ? erro.message : String(erro);
        console.error(`[shutdown] falhou: ${motivo}`);
        process.exit(1);
      });
  };

  process.on("SIGINT", () => desligar("SIGINT"));
  process.on("SIGTERM", () => desligar("SIGTERM"));
}

try {
  await main();
} catch (erro: unknown) {
  const motivo = erro instanceof Error ? erro.message : String(erro);
  console.error(`[boot] FALHOU: ${motivo}`);
  process.exitCode = 1;
  await desconectarPrisma();
}
