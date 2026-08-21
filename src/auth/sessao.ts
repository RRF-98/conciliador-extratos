/**
 * Ciclo de vida da sessao opaca.
 *
 * Modelo (ver README): o cookie carrega um token aleatorio de 256 bits; o banco
 * guarda apenas o SHA-256 dele. Nenhuma informacao de autorizacao viaja no
 * cliente - o estado e sempre lido do banco, entao revogar e um UPDATE.
 *
 * Sessao tem dois estagios:
 *   - PARCIAL  (`totpValidado = false`): passou pela senha, ainda nao pelo 2FA.
 *     TTL curto. So abre as rotas de conclusao do 2FA.
 *   - COMPLETA (`totpValidado = true`): TTL normal, acesso ao sistema.
 *
 * O token e ROTACIONADO ao promover: a sessao parcial e revogada e nasce outra.
 * Sem isso, o identificador capturado antes do 2FA continuaria valendo depois -
 * session fixation classica.
 */
import type { FastifyReply, FastifyRequest } from "fastify";

import { ehProducao, env } from "../config/env.js";
import { getPrisma } from "../db/prisma.js";
import { gerarTokenOpaco, hashDeToken } from "../crypto/tokens.js";

export const NOME_COOKIE = "conciliador_sessao";

/** Evita um UPDATE por requisicao so para mexer no `ultimoUsoEm`. */
const INTERVALO_TOQUE_MS = 60_000;

export interface UsuarioDaSessao {
  id: string;
  email: string;
  usuario: string;
  nome: string;
  emailVerificado: boolean;
  totpAtivo: boolean;
  totpSecretCifrado: Uint8Array | null;
  desativadoEm: Date | null;
}

export interface SessaoResolvida {
  id: string;
  totpValidado: boolean;
  expiraEm: Date;
  usuario: UsuarioDaSessao;
}

export interface DadosNovaSessao {
  parcial: boolean;
  ip?: string | undefined;
  userAgent?: string | undefined;
  rotacionadaDeId?: string | undefined;
}

function ttlMinutos(parcial: boolean): number {
  const configuracao = env();
  return parcial ? configuracao.SESSION_PARCIAL_TTL_MINUTOS : configuracao.SESSION_TTL_MINUTOS;
}

/** Cria a sessao e devolve o token EM CLARO - unica vez em que ele existe. */
export async function criarSessao(
  userId: string,
  dados: DadosNovaSessao,
): Promise<{ token: string; expiraEm: Date }> {
  const token = gerarTokenOpaco();
  const expiraEm = new Date(Date.now() + ttlMinutos(dados.parcial) * 60_000);

  await getPrisma().session.create({
    data: {
      tokenHash: hashDeToken(token),
      userId,
      totpValidado: !dados.parcial,
      expiraEm,
      ip: dados.ip ?? null,
      userAgent: dados.userAgent?.slice(0, 255) ?? null,
      rotacionadaDeId: dados.rotacionadaDeId ?? null,
    },
  });

  return { token, expiraEm };
}

/**
 * Resolve o token do cookie. Retorna `null` para sessao inexistente, revogada,
 * expirada ou de conta desativada - todos tratados igual, para nao informar ao
 * cliente qual dos casos ocorreu.
 */
export async function resolverSessao(token: string): Promise<SessaoResolvida | null> {
  const prisma = getPrisma();

  const sessao = await prisma.session.findUnique({
    where: { tokenHash: hashDeToken(token) },
    select: {
      id: true,
      totpValidado: true,
      expiraEm: true,
      revogadaEm: true,
      ultimoUsoEm: true,
      user: {
        select: {
          id: true,
          email: true,
          usuario: true,
          nome: true,
          emailVerificado: true,
          totpAtivo: true,
          totpSecretCifrado: true,
          desativadoEm: true,
        },
      },
    },
  });

  if (sessao === null) return null;
  if (sessao.revogadaEm !== null) return null;
  if (sessao.expiraEm.getTime() <= Date.now()) return null;
  if (sessao.user.desativadoEm !== null) return null;

  if (Date.now() - sessao.ultimoUsoEm.getTime() > INTERVALO_TOQUE_MS) {
    await prisma.session.update({
      where: { id: sessao.id },
      data: { ultimoUsoEm: new Date() },
    });
  }

  return {
    id: sessao.id,
    totpValidado: sessao.totpValidado,
    expiraEm: sessao.expiraEm,
    usuario: sessao.user,
  };
}

/** Revoga uma sessao. Idempotente: revogar duas vezes nao e erro. */
export async function revogarSessao(id: string): Promise<void> {
  await getPrisma().session.updateMany({
    where: { id, revogadaEm: null },
    data: { revogadaEm: new Date() },
  });
}

/**
 * Revoga todas as sessoes ativas do usuario. Chamado na troca de senha e no
 * reset: se a senha vazou, a sessao aberta pelo atacante tem que morrer junto.
 */
export async function revogarSessoesDoUsuario(userId: string): Promise<number> {
  const resultado = await getPrisma().session.updateMany({
    where: { userId, revogadaEm: null },
    data: { revogadaEm: new Date() },
  });

  return resultado.count;
}

/**
 * Grava o cookie de sessao.
 *
 *  - httpOnly: JavaScript da pagina nao le o token (XSS nao rouba sessao).
 *  - secure:   so viaja em HTTPS (em producao; em dev http local isso impediria
 *              o cookie de voltar).
 *  - sameSite strict: o navegador nao anexa o cookie em requisicao originada de
 *              outro site - defesa de CSRF por construcao. O link de verificacao
 *              de e-mail nao depende de cookie, entao nada quebra.
 *  - assinado: detecta adulteracao antes mesmo de consultar o banco.
 */
export function definirCookieSessao(resposta: FastifyReply, token: string, expiraEm: Date): void {
  resposta.setCookie(NOME_COOKIE, token, {
    httpOnly: true,
    secure: ehProducao(),
    sameSite: "strict",
    signed: true,
    path: "/",
    expires: expiraEm,
  });
}

export function limparCookieSessao(resposta: FastifyReply): void {
  resposta.clearCookie(NOME_COOKIE, { path: "/" });
}

/** Token em claro do cookie, ja com a assinatura conferida. */
export function tokenDoCookie(requisicao: FastifyRequest): string | undefined {
  const bruto = requisicao.cookies[NOME_COOKIE];
  if (bruto === undefined) return undefined;

  const conferido = requisicao.unsignCookie(bruto);

  // Assinatura invalida = cookie forjado ou COOKIE_SECRET trocado. Fail closed.
  return conferido.valid && conferido.value !== null ? conferido.value : undefined;
}
