/**
 * Camada 4, parte 2: alerta.
 *
 * A trilha registra tudo; este modulo olha a trilha e decide o que merece
 * acordar alguem. Dois gatilhos, ambos configuraveis:
 *
 *   - falhas de login na mesma conta na janela  -> ataque direcionado
 *   - falhas de login vindas do mesmo IP        -> varredura / credential stuffing
 *
 * O alerta em si vira uma entrada ALERTA_SEGURANCA na propria trilha (que e
 * append-only) e, se houver ALERTA_WEBHOOK_URL, um POST.
 *
 * O payload do webhook sai MASCARADO. Webhook e destino externo: mandar o
 * e-mail inteiro de quem esta sob ataque seria vazar dado pessoal para fora do
 * sistema para resolver um problema de seguranca - troca ruim.
 */
import { env } from "../config/env.js";
import {
  contarPorAlvo,
  contarPorIp,
  registrarAuditoria,
  ultimoSucessoPorAlvo,
  type OrigemRequisicao,
} from "../audit/log.js";

/** Teto de espera do webhook. Alerta nao pode segurar o request do usuario. */
const TIMEOUT_WEBHOOK_MS = 3_000;

export type MotivoAlerta = "FALHAS_POR_CONTA" | "FALHAS_POR_IP";

/**
 * `joao.silva@empresa.com.br` -> `j***@empresa.com.br`.
 * Mantem o dominio (util para triagem) e descarta o identificador da pessoa.
 */
export function mascararIdentificador(valor: string): string {
  const arroba = valor.indexOf("@");

  if (arroba <= 0) {
    return `${valor.slice(0, 1)}***`;
  }

  return `${valor.slice(0, 1)}***${valor.slice(arroba)}`;
}

async function dispararWebhook(payload: Record<string, string | number>): Promise<void> {
  const destino = env().ALERTA_WEBHOOK_URL;
  if (destino === undefined) return;

  try {
    const resposta = await fetch(destino, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(TIMEOUT_WEBHOOK_MS),
    });

    if (!resposta.ok) {
      console.error(`[alerta] webhook respondeu ${resposta.status}`);
    }
  } catch (erro: unknown) {
    // Endpoint de alerta fora do ar nao pode derrubar o login de quem esta
    // tentando entrar. Registra e segue.
    const motivo = erro instanceof Error ? erro.message : String(erro);
    console.error(`[alerta] webhook falhou: ${motivo}`);
  }
}

/** Emite o alerta: trilha + webhook. */
export async function emitirAlerta(
  motivo: MotivoAlerta,
  detalhe: { alvo?: string | undefined; ocorrencias: number; janelaMinutos: number },
  origem: OrigemRequisicao,
): Promise<void> {
  const alvoMascarado = detalhe.alvo === undefined ? undefined : mascararIdentificador(detalhe.alvo);

  await registrarAuditoria({
    acao: "ALERTA_SEGURANCA",
    // A trilha e interna e ja guarda o alvo nos eventos de falha; manter o alvo
    // aqui permite correlacionar sem consultar outra tabela.
    alvo: detalhe.alvo,
    ip: origem.ip,
    userAgent: origem.userAgent,
    metadata: {
      motivo,
      ocorrencias: detalhe.ocorrencias,
      janelaMinutos: detalhe.janelaMinutos,
    },
  });

  await dispararWebhook({
    evento: "alerta_seguranca",
    motivo,
    alvo: alvoMascarado ?? "(sem alvo)",
    ocorrencias: detalhe.ocorrencias,
    janelaMinutos: detalhe.janelaMinutos,
    quando: new Date().toISOString(),
  });
}

/**
 * Avalia os gatilhos apos uma falha de login ja registrada na trilha.
 * Nao lanca: alerta e observabilidade, nao caminho critico.
 */
export async function avaliarGatilhosDeLogin(
  alvo: string,
  origem: OrigemRequisicao,
): Promise<void> {
  const configuracao = env();
  const janela = configuracao.ALERTA_JANELA_MINUTOS;

  try {
    const piso = await ultimoSucessoPorAlvo(alvo, janela);

    const [porConta, porIp] = await Promise.all([
      contarPorAlvo("LOGIN_FALHA", alvo, janela, piso),
      contarPorIp("LOGIN_FALHA", origem.ip, janela),
    ]);

    if (porConta >= configuracao.ALERTA_FALHAS_POR_CONTA) {
      await emitirAlerta(
        "FALHAS_POR_CONTA",
        { alvo, ocorrencias: porConta, janelaMinutos: janela },
        origem,
      );
    }

    if (porIp >= configuracao.ALERTA_FALHAS_POR_IP) {
      await emitirAlerta(
        "FALHAS_POR_IP",
        { alvo: undefined, ocorrencias: porIp, janelaMinutos: janela },
        origem,
      );
    }
  } catch (erro: unknown) {
    const motivo = erro instanceof Error ? erro.message : String(erro);
    console.error(`[alerta] avaliacao de gatilho falhou: ${motivo}`);
  }
}

/**
 * Bloqueio temporario: a conta esta trancada agora?
 *
 * Conta falhas do alvo na janela. Diferente do alerta, o retorno NEGA acesso -
 * por isso, em caso de erro na consulta, o comportamento e fail closed: se nao
 * da para saber se a conta esta sob ataque, nao se abre a porta.
 */
export async function contaBloqueada(alvo: string): Promise<boolean> {
  const configuracao = env();

  try {
    const piso = await ultimoSucessoPorAlvo(alvo, configuracao.BLOQUEIO_JANELA_MINUTOS);
    const falhas = await contarPorAlvo(
      "LOGIN_FALHA",
      alvo,
      configuracao.BLOQUEIO_JANELA_MINUTOS,
      piso,
    );

    return falhas >= configuracao.BLOQUEIO_FALHAS_POR_CONTA;
  } catch (erro: unknown) {
    const motivo = erro instanceof Error ? erro.message : String(erro);
    console.error(`[alerta] checagem de bloqueio falhou, negando acesso: ${motivo}`);
    return true;
  }
}
