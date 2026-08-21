/**
 * Carrega o arquivo .env para process.env.
 *
 * Usa `process.loadEnvFile` (nativo do Node 20.12+), entao nao ha dependencia de
 * pacote para isso. Deve ser importado ANTES de qualquer chamada a `env()`.
 *
 * Em producao o normal e o ambiente ja vir injetado pelo orquestrador
 * (systemd, Docker, secret manager). Por isso a ausencia do arquivo nao e erro.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";

let carregado = false;

export function carregarArquivoEnv(caminho = resolve(process.cwd(), ".env")): void {
  if (carregado) return;
  carregado = true;

  if (!existsSync(caminho)) return;

  try {
    process.loadEnvFile(caminho);
  } catch (erro) {
    // Arquivo existe mas esta malformado. Falha alto: seguir com metade das
    // variaveis carregadas produz erro incompreensivel la na frente.
    const motivo = erro instanceof Error ? erro.message : String(erro);
    throw new Error(`Falha ao ler ${caminho}: ${motivo}`);
  }
}
