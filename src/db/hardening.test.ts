/**
 * Teste de integracao dos controles de banco.
 *
 * Testa pelo CAMINHO NEGATIVO: nao basta conferir que a app consegue trabalhar,
 * e preciso provar que ela NAO consegue fazer o que foi proibido. Um controle que
 * so foi testado no caminho feliz nao foi testado.
 *
 * Exige o banco no ar e `npm run db:harden` ja aplicado.
 */
import { afterAll, describe, expect, it } from "vitest";

import { desconectarPrisma, getPrisma } from "./prisma.js";

const prisma = getPrisma();

afterAll(async () => {
  await desconectarPrisma();
});

describe("camada 2 - role de runtime sem DDL", () => {
  it("conecta como conciliador_app, nao como owner nem superuser", async () => {
    const [linha] = await prisma.$queryRaw<Array<{ usuario: string }>>`
      SELECT current_user AS usuario
    `;

    expect(linha?.usuario).toBe("conciliador_app");
  });

  it("nao tem privilegio CREATE no schema public", async () => {
    const [linha] = await prisma.$queryRaw<Array<{ permitido: boolean }>>`
      SELECT has_schema_privilege(current_user, 'public', 'CREATE') AS permitido
    `;

    expect(linha?.permitido).toBe(false);
  });

  it("nao consegue criar tabela", async () => {
    await expect(
      prisma.$executeRawUnsafe('CREATE TABLE "teste_privilegio" (id int)'),
    ).rejects.toThrow();
  });

  it("nao consegue derrubar tabela existente", async () => {
    await expect(prisma.$executeRawUnsafe('DROP TABLE "usuario"')).rejects.toThrow();
  });

  it("nao e superuser", async () => {
    const [linha] = await prisma.$queryRaw<Array<{ super: boolean }>>`
      SELECT usesuper AS "super" FROM pg_user WHERE usename = current_user
    `;

    expect(linha?.super).toBe(false);
  });
});

describe("camada 4 - audit_log append-only", () => {
  it("permite INSERT", async () => {
    const inseridos = await prisma.$executeRaw`
      INSERT INTO audit_log (acao, alvo) VALUES ('LOGIN_FALHA'::"AcaoAudit", 'teste-append-only')
    `;

    expect(inseridos).toBe(1);
  });

  it("permite SELECT", async () => {
    const linhas = await prisma.$queryRaw<Array<{ total: bigint }>>`
      SELECT count(*) AS total FROM audit_log WHERE alvo = 'teste-append-only'
    `;

    expect(Number(linhas[0]?.total ?? 0)).toBeGreaterThan(0);
  });

  it("NAO permite UPDATE - trilha nao pode ser reescrita", async () => {
    await expect(
      prisma.$executeRawUnsafe(`UPDATE audit_log SET alvo = 'adulterado'`),
    ).rejects.toThrow(/permission denied/i);
  });

  it("NAO permite DELETE - trilha nao pode ser apagada", async () => {
    await expect(
      prisma.$executeRawUnsafe(`DELETE FROM audit_log`),
    ).rejects.toThrow(/permission denied/i);
  });

  it("NAO permite TRUNCATE", async () => {
    await expect(prisma.$executeRawUnsafe("TRUNCATE audit_log")).rejects.toThrow(
      /permission denied/i,
    );
  });
});

describe("tipos que o dominio financeiro exige", () => {
  it("valor de lancamento e NUMERIC, nunca float", async () => {
    const [coluna] = await prisma.$queryRaw<Array<{ tipo: string; escala: number }>>`
      SELECT data_type AS tipo, numeric_scale AS escala
      FROM information_schema.columns
      WHERE table_name = 'lancamento' AND column_name = 'valor'
    `;

    expect(coluna?.tipo).toBe("numeric");
    expect(coluna?.escala).toBe(2);
  });

  it("timestamps carregam timezone", async () => {
    const linhas = await prisma.$queryRaw<Array<{ coluna: string; tipo: string }>>`
      SELECT column_name AS coluna, data_type AS tipo
      FROM information_schema.columns
      WHERE table_name = 'usuario' AND column_name IN ('criadoEm', 'atualizadoEm')
    `;

    expect(linhas).toHaveLength(2);
    for (const linha of linhas) {
      expect(linha.tipo).toBe("timestamp with time zone");
    }
  });

  it("email do usuario tem constraint UNIQUE no banco, nao so na aplicacao", async () => {
    const [linha] = await prisma.$queryRaw<Array<{ total: bigint }>>`
      SELECT count(*) AS total
      FROM pg_index i
      JOIN pg_class t ON t.oid = i.indrelid
      JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY (i.indkey)
      WHERE t.relname = 'usuario' AND a.attname = 'email' AND i.indisunique
    `;

    expect(Number(linha?.total ?? 0)).toBeGreaterThan(0);
  });
});
