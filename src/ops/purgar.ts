/**
 * Expurgo de dado que ja cumpriu sua finalidade.
 *
 * Duas motivacoes distintas:
 *
 *  1. Higiene: sessao expirada e token de uso unico ja consumido nao servem
 *     mais para nada e so engordam a tabela que o login consulta.
 *  2. LGPD, principio da necessidade: a trilha de auditoria guarda e-mail
 *     (dado pessoal) no campo `alvo`. Log de seguranca sem prazo de retencao e
 *     coleta indefinida - por isso ha um teto em dias, configuravel.
 *
 * A trilha e append-only para o role de runtime (camada 4), entao o DELETE dela
 * so pode sair pelo OWNER, via psql. Isso e proposital: a aplicacao continua
 * sem conseguir apagar evidencia, mesmo comprometida. O expurgo e uma operacao
 * administrativa, agendada, e nao um caminho de codigo alcancavel por request.
 *
 * Rodar periodicamente (Agendador de Tarefas / cron), junto do backup.
 */
import { env } from "../config/env.js";
import { desconectarPrisma, getPrisma } from "../db/prisma.js";
import { psqlNoContainer, validarIdentificadorSql } from "./docker.js";

/** Tabela da trilha (nome fisico, ver @@map no schema.prisma). */
const TABELA_AUDITORIA = "audit_log";

async function purgarSessoesETokens(diasGraca: number): Promise<void> {
  const prisma = getPrisma();
  const corte = new Date(Date.now() - diasGraca * 24 * 60 * 60 * 1000);

  // Sessao morta ha mais de `diasGraca`: nao pode mais ser reativada, e o
  // registro nao ajuda em nada que a auditoria ja nao registre.
  const sessoes = await prisma.session.deleteMany({
    where: { OR: [{ expiraEm: { lt: corte } }, { revogadaEm: { lt: corte } }] },
  });

  const tokens = await prisma.token.deleteMany({
    where: { OR: [{ expiraEm: { lt: corte } }, { usadoEm: { lt: corte } }] },
  });

  console.log(`[purga] sessoes removidas: ${sessoes.count}`);
  console.log(`[purga] tokens removidos: ${tokens.count}`);
}

async function purgarAuditoria(diasRetencao: number): Promise<void> {
  const banco = validarIdentificadorSql(process.env["DB_NAME"] ?? "conciliador", "DB_NAME");
  const owner = validarIdentificadorSql(
    process.env["DB_OWNER_USER"] ?? "conciliador_owner",
    "DB_OWNER_USER",
  );

  // `diasRetencao` ja veio validado como inteiro positivo pelo schema de env;
  // ainda assim vai por make_interval, e nao por concatenacao de texto de
  // intervalo, para nao existir caminho de interpolacao livre em SQL.
  const sql = `
BEGIN;
DELETE FROM "${TABELA_AUDITORIA}"
 WHERE quando < now() - make_interval(days => ${Math.trunc(diasRetencao)});
COMMIT;
`;

  const { codigo, stdout, stderr } = await psqlNoContainer(owner, banco, sql, {
    varSenha: "APP_OWNER_PASSWORD",
  });

  if (stdout.trim()) console.log(stdout.trim());

  if (codigo !== 0) {
    console.error(stderr.trim());
    throw new Error(`psql saiu com codigo ${codigo}. Auditoria NAO expurgada.`);
  }
}

async function main(): Promise<void> {
  const configuracao = env();

  console.log(
    `[purga] retencao: sessao/token ${configuracao.RETENCAO_SESSAO_DIAS} dia(s), ` +
      `auditoria ${configuracao.RETENCAO_AUDITORIA_DIAS} dia(s)`,
  );

  await purgarSessoesETokens(configuracao.RETENCAO_SESSAO_DIAS);
  await purgarAuditoria(configuracao.RETENCAO_AUDITORIA_DIAS);

  console.log("[purga] concluida");
}

try {
  await main();
} catch (erro: unknown) {
  const motivo = erro instanceof Error ? erro.message : String(erro);
  console.error(`[purga] FALHOU: ${motivo}`);
  process.exitCode = 1;
} finally {
  await desconectarPrisma();
}
