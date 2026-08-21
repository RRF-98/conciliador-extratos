/**
 * Entrega de e-mail transacional (verificacao de conta e reset de senha).
 *
 * Esta etapa NAO fala SMTP. Existem dois drivers, ambos locais:
 *   - `log`:     imprime a mensagem no console. Uso: desenvolvimento.
 *   - `arquivo`: grava um .eml em MAIL_DIR. Uso: teste manual e QA.
 *
 * Producao e recusada no boot (ver config/env.ts) em vez de "entregar" para
 * lugar nenhum: usuario que nunca recebe o link de verificacao nao consegue
 * usar a conta, e a falha seria silenciosa.
 *
 * O corpo carrega um token de uso unico. Por isso o driver `log` so e aceitavel
 * fora de producao - e por isso o assunto/corpo nunca vao para a auditoria.
 */
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";

import { env } from "../config/env.js";

export interface Mensagem {
  para: string;
  assunto: string;
  texto: string;
}

function cabecalhoEml(mensagem: Mensagem): string {
  const data = new Date().toUTCString();

  return [
    `From: ${env().MAIL_REMETENTE}`,
    `To: ${mensagem.para}`,
    `Subject: ${mensagem.assunto}`,
    `Date: ${data}`,
    "Content-Type: text/plain; charset=utf-8",
    "",
    mensagem.texto,
    "",
  ].join("\r\n");
}

/**
 * Envia a mensagem. Lanca se o driver falhar - o chamador decide se isso
 * derruba a operacao ou vira aviso, mas nunca fica invisivel.
 */
export async function enviarEmail(mensagem: Mensagem): Promise<void> {
  const configuracao = env();

  if (configuracao.MAIL_DRIVER === "arquivo") {
    const diretorio = resolve(process.cwd(), configuracao.MAIL_DIR);
    await mkdir(diretorio, { recursive: true });

    // Nome sorteado: previsivel permitiria a outro processo local adivinhar o
    // arquivo e ler o token antes do usuario.
    const caminho = resolve(diretorio, `${Date.now()}-${randomUUID()}.eml`);
    await writeFile(caminho, cabecalhoEml(mensagem), { encoding: "utf8", mode: 0o600 });

    console.log(`[mail] gravado em ${caminho}`);
    return;
  }

  console.log(
    `[mail] para=${mensagem.para} assunto="${mensagem.assunto}"\n${mensagem.texto}`,
  );
}
