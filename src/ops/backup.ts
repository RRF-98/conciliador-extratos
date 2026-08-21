/**
 * Backup diario com verificacao de restore.
 *
 * Backup que nunca foi restaurado nao e backup - e um arquivo. Por isso este
 * script nao para no dump: ele restaura o dump num banco descartavel dentro do
 * mesmo container e confere que as tabelas voltaram. Se o restore falhar, o
 * script sai com codigo != 0 e o backup e marcado como suspeito.
 *
 * Formato custom (-Fc): comprimido e permite restore seletivo, ao contrario do
 * SQL puro.
 *
 * Uso: npm run db:backup
 * Agendar diariamente (Agendador de Tarefas do Windows ou cron).
 */
import { mkdir, readdir, rename, stat, unlink } from "node:fs/promises";
import { resolve } from "node:path";

import { carregarArquivoEnv } from "../config/dotenv.js";
import {
  comandoComSenha,
  executar,
  psqlNoContainer,
  SERVICO_DB,
  validarIdentificadorSql,
} from "./docker.js";

/** Diretorio de backup no host (montado em /backups no container). */
const DIR_BACKUP = resolve(process.cwd(), "backups");
/** Retencao: dumps mais antigos que isso sao removidos. */
const RETENCAO_DIAS = 14;
/**
 * Piso de seguranca da retencao: nunca deixar o diretorio com menos que isso.
 * Sem o piso, uma maquina desligada por mais de RETENCAO_DIAS voltaria e
 * apagaria TODOS os dumps por idade - a rotina de retencao viraria a causa da
 * perda de dado que ela existe para evitar.
 */
const MINIMO_DUMPS_RETIDOS = 3;

function carimboDeTempo(): string {
  // ISO sem caractere invalido para nome de arquivo no Windows.
  return new Date().toISOString().replace(/[:.]/g, "-");
}

async function limparAntigos(): Promise<number> {
  const limite = Date.now() - RETENCAO_DIAS * 24 * 60 * 60 * 1000;

  const nomes = (await readdir(DIR_BACKUP)).filter((n) => n.endsWith(".dump"));

  const dumps = await Promise.all(
    nomes.map(async (nome) => {
      const caminho = resolve(DIR_BACKUP, nome);
      return { caminho, mtimeMs: (await stat(caminho)).mtimeMs };
    }),
  );

  // Mais recente primeiro. Os MINIMO_DUMPS_RETIDOS do topo sao intocaveis.
  dumps.sort((a, b) => b.mtimeMs - a.mtimeMs);

  let removidos = 0;
  for (const dump of dumps.slice(MINIMO_DUMPS_RETIDOS)) {
    if (dump.mtimeMs < limite) {
      await unlink(dump.caminho);
      removidos += 1;
    }
  }

  return removidos;
}

async function main(): Promise<void> {
  carregarArquivoEnv();

  const banco = validarIdentificadorSql(process.env["DB_NAME"] ?? "conciliador", "DB_NAME");
  const superuser = validarIdentificadorSql(
    process.env["DB_SUPERUSER"] ?? "postgres",
    "DB_SUPERUSER",
  );

  await mkdir(DIR_BACKUP, { recursive: true });

  const nomeArquivo = `${banco}-${carimboDeTempo()}.dump`;
  const caminhoNoContainer = `/backups/${nomeArquivo}`;

  // --- 1. Dump ---------------------------------------------------------------
  console.log(`[backup] gerando ${nomeArquivo}`);
  const dump = await executar("docker", [
    "compose",
    "exec",
    "-T",
    SERVICO_DB,
    ...comandoComSenha("pg_dump", "POSTGRES_PASSWORD", [
      "--username",
      superuser,
      "--dbname",
      banco,
      "--format=custom",
      "--compress=9",
      "--file",
      caminhoNoContainer,
    ]),
  ]);

  if (dump.codigo !== 0) {
    console.error(dump.stderr.trim());
    throw new Error(`pg_dump falhou (codigo ${dump.codigo})`);
  }

  const info = await stat(resolve(DIR_BACKUP, nomeArquivo));
  if (info.size === 0) {
    throw new Error("dump gerado com 0 bytes");
  }
  console.log(`[backup] dump ok: ${(info.size / 1024).toFixed(1)} KiB`);

  // --- 2. Restore de verificacao --------------------------------------------
  // Banco descartavel, recriado do zero a cada execucao. Nunca toca o banco real.
  const bancoTeste = `${banco}_restore_check`;
  validarIdentificadorSql(bancoTeste, "banco de verificacao");

  console.log(`[backup] verificando restore em ${bancoTeste}`);

  const recriar = await psqlNoContainer(
    superuser,
    "postgres",
    `DROP DATABASE IF EXISTS "${bancoTeste}"; CREATE DATABASE "${bancoTeste}";`,
  );
  if (recriar.codigo !== 0) {
    console.error(recriar.stderr.trim());
    throw new Error("nao foi possivel preparar o banco de verificacao");
  }

  const restore = await executar("docker", [
    "compose",
    "exec",
    "-T",
    SERVICO_DB,
    ...comandoComSenha("pg_restore", "POSTGRES_PASSWORD", [
      "--username",
      superuser,
      "--dbname",
      bancoTeste,
      "--exit-on-error",
      "--no-owner",
      "--no-privileges",
      caminhoNoContainer,
    ]),
  ]);

  if (restore.codigo !== 0) {
    console.error(restore.stderr.trim());
    // Renomeia para que o arquivo reprovado nunca seja confundido com um backup
    // valido na hora do desespero.
    await rename(
      resolve(DIR_BACKUP, nomeArquivo),
      resolve(DIR_BACKUP, `${nomeArquivo}.suspeito`),
    );
    throw new Error(`RESTORE FALHOU. Dump marcado como ${nomeArquivo}.suspeito`);
  }

  const sqlContagem =
    "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public';";

  // tuplesOnly garante que stdout seja so o numero. Sem isso o rodape "(1 row)"
  // entra na conta e o total sai inflado - a verificacao passaria com dump ruim.
  const contagemRestaurada = await psqlNoContainer(superuser, bancoTeste, sqlContagem, {
    tuplesOnly: true,
  });
  const contagemOrigem = await psqlNoContainer(superuser, banco, sqlContagem, {
    tuplesOnly: true,
  });

  const tabelas = Number.parseInt(contagemRestaurada.stdout.trim(), 10);
  const esperadas = Number.parseInt(contagemOrigem.stdout.trim(), 10);

  if (!Number.isInteger(tabelas) || !Number.isInteger(esperadas)) {
    throw new Error("nao foi possivel contar as tabelas para verificar o restore");
  }

  // Comparar com a ORIGEM, e nao com "> 0": um dump truncado ainda traz algumas
  // tabelas e passaria por um limiar fixo.
  if (tabelas !== esperadas) {
    throw new Error(
      `restore trouxe ${tabelas} tabelas, origem tem ${esperadas} - dump incompleto`,
    );
  }
  console.log(`[backup] restore verificado: ${tabelas}/${esperadas} tabelas`);

  // Limpa o banco de verificacao. Nao deixa lixo ocupando disco.
  await psqlNoContainer(superuser, "postgres", `DROP DATABASE IF EXISTS "${bancoTeste}";`);

  // --- 3. Retencao -----------------------------------------------------------
  const removidos = await limparAntigos();
  console.log(`[backup] retencao: ${removidos} dump(s) com mais de ${RETENCAO_DIAS} dias removido(s)`);
  console.log("[backup] concluido");
}

main().catch((erro: unknown) => {
  const motivo = erro instanceof Error ? erro.message : String(erro);
  console.error(`[backup] FALHOU: ${motivo}`);
  process.exitCode = 1;
});
