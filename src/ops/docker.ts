/**
 * Helper para executar comandos dentro do container do Postgres.
 *
 * Usa spawn com array de argumentos (nunca string concatenada + shell), entao
 * nao existe superficie de injecao de comando mesmo que um valor venha de config.
 */
import { spawn } from "node:child_process";

export interface ResultadoComando {
  codigo: number;
  stdout: string;
  stderr: string;
}

/** Nome do servico no docker-compose.yml. */
export const SERVICO_DB = "db";

/**
 * Executa um comando e resolve com o resultado.
 * Nao lanca em exit code != 0 - quem chama decide o que fazer com a falha.
 */
export function executar(
  comando: string,
  args: readonly string[],
  opcoes: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
): Promise<ResultadoComando> {
  return new Promise((resolve, reject) => {
    const processo = spawn(comando, [...args], {
      // shell: false e o default e precisa continuar assim.
      shell: false,
      windowsHide: true,
      ...(opcoes.cwd === undefined ? {} : { cwd: opcoes.cwd }),
      ...(opcoes.env === undefined ? {} : { env: opcoes.env }),
    });

    let stdout = "";
    let stderr = "";

    processo.stdout.on("data", (pedaco: Buffer) => {
      stdout += pedaco.toString("utf8");
    });
    processo.stderr.on("data", (pedaco: Buffer) => {
      stderr += pedaco.toString("utf8");
    });

    processo.on("error", (erro) => {
      reject(new Error(`Falha ao executar "${comando}": ${erro.message}`));
    });

    processo.on("close", (codigo) => {
      resolve({ codigo: codigo ?? -1, stdout, stderr });
    });
  });
}

/**
 * Monta a invocacao de um binario do Postgres DENTRO do container, com a senha
 * lida de uma variavel que ja existe no ambiente do proprio container.
 *
 * A senha nunca vira argumento do `docker` no host - argumento aparece na lista
 * de processos e em log de shell. O valor so e resolvido pelo `sh` de dentro do
 * container, onde a variavel ja mora.
 *
 * Os argumentos vao por `"$@"`, entao nao ha concatenacao em string de shell.
 */
export function comandoComSenha(binario: string, varSenha: string, args: readonly string[]): string[] {
  validarIdentificadorSql(varSenha.toLowerCase(), "variavel de senha");

  return [
    "sh",
    "-c",
    `PGPASSWORD="$${varSenha}" exec ${binario} "$@"`,
    binario, // vira $0 dentro do sh -c; os demais viram $@
    ...args,
  ];
}

/**
 * Roda psql dentro do container, alimentando o SQL por stdin.
 *
 * `tuplesOnly` liga `-t -A`: sem cabecalho, sem alinhamento e sem o rodape
 * "(N rows)". Obrigatorio quando o chamador vai PARSEAR o resultado - a saida
 * decorada mistura o rodape com o dado e produz numero errado silenciosamente.
 */
export function psqlNoContainer(
  usuario: string,
  banco: string,
  sql: string,
  opcoes: { tuplesOnly?: boolean; varSenha?: string } = {},
): Promise<ResultadoComando> {
  return new Promise((resolve, reject) => {
    const processo = spawn(
      "docker",
      [
        "compose",
        "exec",
        "-T", // sem TTY: permite escrever no stdin
        SERVICO_DB,
        ...comandoComSenha("psql", opcoes.varSenha ?? "POSTGRES_PASSWORD", [
          "-v",
          "ON_ERROR_STOP=1",
          ...(opcoes.tuplesOnly === true ? ["-t", "-A"] : []),
          "--username",
          usuario,
          "--dbname",
          banco,
        ]),
      ],
      { shell: false, windowsHide: true },
    );

    let stdout = "";
    let stderr = "";

    processo.stdout.on("data", (p: Buffer) => {
      stdout += p.toString("utf8");
    });
    processo.stderr.on("data", (p: Buffer) => {
      stderr += p.toString("utf8");
    });

    processo.on("error", (erro) => {
      reject(new Error(`Falha ao chamar docker: ${erro.message}`));
    });
    processo.on("close", (codigo) => {
      resolve({ codigo: codigo ?? -1, stdout, stderr });
    });

    processo.stdin.end(sql, "utf8");
  });
}

/**
 * Valida identificador SQL (nome de role, tabela, schema).
 *
 * Identificador NAO pode ser parametrizado por bind - `$1` so vale para valor.
 * Como precisa ser interpolado, a unica defesa e allowlist estrita de formato.
 * Sem isso, um nome de role vindo de config viraria SQL injection direto.
 */
export function validarIdentificadorSql(nome: string, rotulo: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(nome)) {
    throw new Error(
      `${rotulo} invalido: "${nome}". Use apenas [a-z0-9_], comecando por letra ou _, ate 63 chars.`,
    );
  }
  return nome;
}
