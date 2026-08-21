/**
 * Configuracao do Prisma CLI (migrate, introspect, studio).
 *
 * A partir do Prisma 7 a connection string saiu do schema.prisma e vem para ca.
 * Isso favorece a separacao de privilegio que o projeto exige:
 *
 *   - AQUI     -> MIGRATION_DATABASE_URL, role `conciliador_owner`, COM DDL.
 *                 So o CLI usa. Nunca e carregada pelo processo da aplicacao.
 *   - RUNTIME  -> DATABASE_URL, role `conciliador_app`, SEM DDL.
 *                 Injetada no PrismaClient via driver adapter (src/db/prisma.ts).
 *
 * Se as duas fossem a mesma variavel, uma SQL injection no runtime teria DDL.
 */
import { defineConfig } from "prisma/config";

// O CLI nao carrega .env sozinho no Prisma 7.
process.loadEnvFile?.();

const urlMigration = process.env["MIGRATION_DATABASE_URL"];

if (urlMigration === undefined || urlMigration === "") {
  // Fail closed: sem a URL correta, o CLI cairia num default silencioso.
  throw new Error(
    "MIGRATION_DATABASE_URL nao definida. Copie .env.example para .env e preencha.",
  );
}

// `prisma migrate dev` compara o schema com um banco limpo (shadow) para gerar o
// diff. O caminho padrao exige CREATEDB no role de migration; aqui apontamos um
// banco de shadow dedicado, ja criado pelo initdb e pertencente ao owner, para
// nao alargar o privilegio do role.
const urlShadow = process.env["SHADOW_DATABASE_URL"];

export default defineConfig({
  schema: "prisma/schema.prisma",
  datasource: {
    url: urlMigration,
    ...(urlShadow === undefined || urlShadow === "" ? {} : { shadowDatabaseUrl: urlShadow }),
  },
  migrations: {
    path: "prisma/migrations",
  },
});
