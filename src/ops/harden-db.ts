/**
 * Hardening pos-migration do banco.
 *
 * As migrations rodam como `conciliador_owner` e criam as tabelas com privilegio
 * padrao. Este script fecha o que o padrao deixa aberto:
 *
 *  1. audit_log vira append-only para o role de runtime (so INSERT e SELECT).
 *     Nem a propria aplicacao consegue reescrever a trilha depois de gravada -
 *     e uma trilha que o atacante pode editar nao serve como evidencia.
 *  2. Revalida que o role de runtime nao tem CREATE no schema public, mesmo que
 *     uma migration futura mexa nisso sem querer.
 *
 * Rodar SEMPRE depois de `npm run db:migrate`.
 */
import { carregarArquivoEnv } from "../config/dotenv.js";
import { psqlNoContainer, validarIdentificadorSql } from "./docker.js";

/** Tabela da trilha de auditoria (nome fisico, ver @@map no schema.prisma). */
const TABELA_AUDITORIA = "audit_log";

async function main(): Promise<void> {
  carregarArquivoEnv();

  // Estes tres nomes sao de infraestrutura, nao entram no schema de env da app.
  const banco = validarIdentificadorSql(process.env["DB_NAME"] ?? "conciliador", "DB_NAME");
  const owner = validarIdentificadorSql(
    process.env["DB_OWNER_USER"] ?? "conciliador_owner",
    "DB_OWNER_USER",
  );
  const app = validarIdentificadorSql(
    process.env["DB_APP_USER"] ?? "conciliador_app",
    "DB_APP_USER",
  );

  const sql = `
BEGIN;

-- Camada 2: runtime nao cria objeto no schema.
REVOKE CREATE ON SCHEMA public FROM "${app}";

-- Camada 4: trilha append-only.
REVOKE UPDATE, DELETE, TRUNCATE ON TABLE "${TABELA_AUDITORIA}" FROM "${app}";
GRANT SELECT, INSERT ON TABLE "${TABELA_AUDITORIA}" TO "${app}";

-- Objetos futuros criados pelo owner tambem nascem sem DDL para o runtime.
ALTER DEFAULT PRIVILEGES FOR ROLE "${owner}" IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "${app}";

COMMIT;
`;

  console.log(`[harden] aplicando hardening em ${banco} (runtime: ${app})`);

  const { codigo, stdout, stderr } = await psqlNoContainer(owner, banco, sql, {
    // Senha do owner, ja presente no ambiente do container (ver docker-compose.yml).
    varSenha: "APP_OWNER_PASSWORD",
  });

  if (stdout.trim()) console.log(stdout.trim());

  if (codigo !== 0) {
    console.error(stderr.trim());
    throw new Error(`psql saiu com codigo ${codigo}. Hardening NAO aplicado.`);
  }

  console.log("[harden] ok: audit_log append-only, runtime sem CREATE");
}

main().catch((erro: unknown) => {
  const motivo = erro instanceof Error ? erro.message : String(erro);
  console.error(`[harden] FALHOU: ${motivo}`);
  process.exitCode = 1;
});
