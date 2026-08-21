/**
 * Escrita da trilha de auditoria - camada 4.
 *
 * O que entra aqui: quem, o que, quando, de onde. O que NUNCA entra: senha,
 * token em claro, hash de sessao, segredo TOTP, codigo de recuperacao, conteudo
 * de extrato. `metadata` e o campo mais perigoso do sistema justamente por
 * aceitar qualquer coisa - por isso so o chamador monta objeto pequeno e
 * explicito, nunca despeja o corpo da requisicao.
 *
 * A tabela e append-only para o role de runtime (ver src/ops/harden-db.ts):
 * INSERT e SELECT passam, UPDATE/DELETE/TRUNCATE nao.
 */
import { isIP } from "node:net";

import { getPrisma } from "../db/prisma.js";
import type { AcaoAudit } from "../generated/prisma/enums.js";

/** Limite da coluna `userAgent` no schema. */
const MAX_USER_AGENT = 255;
/** Limite da coluna `alvo`. */
const MAX_ALVO = 255;

export interface OrigemRequisicao {
  ip?: string | undefined;
  userAgent?: string | undefined;
}

export interface EntradaAuditoria extends OrigemRequisicao {
  acao: AcaoAudit;
  userId?: string | undefined;
  /** E-mail/usuario tentado quando ainda nao ha conta resolvida. */
  alvo?: string | undefined;
  metadata?: Record<string, string | number | boolean> | undefined;
}

/**
 * IP valido ou `undefined`. A coluna e `inet`: string invalida faz o INSERT
 * inteiro falhar, e perder a trilha por causa de um header forjado seria
 * transformar a auditoria em vetor de negacao.
 */
export function normalizarIp(ip: string | undefined): string | undefined {
  if (ip === undefined) return undefined;

  // Fastify entrega ::ffff:1.2.3.4 quando o socket e dual-stack.
  const limpo = ip.startsWith("::ffff:") ? ip.slice("::ffff:".length) : ip;

  return isIP(limpo) === 0 ? undefined : limpo;
}

function truncar(valor: string | undefined, max: number): string | undefined {
  if (valor === undefined) return undefined;
  return valor.length > max ? valor.slice(0, max) : valor;
}

/**
 * Grava a entrada. Nunca lanca: falha de auditoria e reportada no log do
 * processo, mas nao pode derrubar o fluxo de negocio no meio - um INSERT que
 * falha depois de a senha ja ter sido trocada deixaria estado inconsistente.
 * O retorno diz se gravou, para quem precisar decidir com base nisso.
 */
export async function registrarAuditoria(entrada: EntradaAuditoria): Promise<boolean> {
  try {
    await getPrisma().auditLog.create({
      data: {
        acao: entrada.acao,
        userId: entrada.userId ?? null,
        alvo: truncar(entrada.alvo, MAX_ALVO) ?? null,
        ip: normalizarIp(entrada.ip) ?? null,
        userAgent: truncar(entrada.userAgent, MAX_USER_AGENT) ?? null,
        // Spread condicional: com exactOptionalPropertyTypes, `metadata:
        // undefined` nao e o mesmo que ausente - o Prisma recusa o undefined.
        ...(entrada.metadata === undefined ? {} : { metadata: entrada.metadata }),
      },
    });

    return true;
  } catch (erro: unknown) {
    const motivo = erro instanceof Error ? erro.message : String(erro);
    console.error(`[auditoria] FALHOU ao gravar ${entrada.acao}: ${motivo}`);
    return false;
  }
}

/** Instante de inicio da janela de observacao. */
export function inicioDaJanela(minutos: number, agora: Date = new Date()): Date {
  return new Date(agora.getTime() - minutos * 60_000);
}

/**
 * Conta ocorrencias de uma acao para um alvo (e-mail/usuario tentado) na janela.
 *
 * `piso` ignora o que aconteceu antes de um marco - tipicamente o ultimo login
 * bem-sucedido. Sem isso, quem erra a senha nove vezes e acerta na decima
 * continuaria a um passo do bloqueio pelo resto da janela.
 */
export async function contarPorAlvo(
  acao: AcaoAudit,
  alvo: string,
  minutos: number,
  piso?: Date,
): Promise<number> {
  const inicio = inicioDaJanela(minutos);
  const desde = piso !== undefined && piso > inicio ? piso : inicio;

  return getPrisma().auditLog.count({
    where: { acao, alvo, quando: { gte: desde } },
  });
}

/** Instante do ultimo login bem-sucedido para um alvo dentro da janela. */
export async function ultimoSucessoPorAlvo(
  alvo: string,
  minutos: number,
): Promise<Date | undefined> {
  const linha = await getPrisma().auditLog.findFirst({
    where: { acao: "LOGIN_OK", alvo, quando: { gte: inicioDaJanela(minutos) } },
    orderBy: { quando: "desc" },
    select: { quando: true },
  });

  return linha?.quando;
}

/** Conta ocorrencias de uma acao vindas de um IP na janela. */
export async function contarPorIp(
  acao: AcaoAudit,
  ip: string | undefined,
  minutos: number,
): Promise<number> {
  const normalizado = normalizarIp(ip);
  if (normalizado === undefined) return 0;

  return getPrisma().auditLog.count({
    where: { acao, ip: normalizado, quando: { gte: inicioDaJanela(minutos) } },
  });
}
