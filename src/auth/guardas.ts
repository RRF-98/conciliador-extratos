/**
 * Guards de sessao, compartilhados por todas as rotas autenticadas.
 *
 * Vive fora de `auth/rotas.ts` porque autorizacao nao pertence a um modulo de
 * funcionalidade: se cada area escrevesse o proprio guard, uma delas acabaria
 * esquecendo de exigir o 2FA. Ponto unico, uma regra so.
 */
import type { FastifyReply, FastifyRequest } from "fastify";

import { limparCookieSessao, resolverSessao, tokenDoCookie, type SessaoResolvida } from "./sessao.js";

declare module "fastify" {
  interface FastifyRequest {
    /** Preenchida pelos guards deste modulo. */
    sessao?: SessaoResolvida;
  }
}

/**
 * `exigirTotp = true` cobre as rotas do sistema: sessao parcial (pre-2FA) e
 * tratada como nao autorizada. O default do parametro exige o estagio completo,
 * entao esquecer o argumento fecha o acesso em vez de abrir.
 */
export function exigirSessao(exigirTotp = true) {
  return async function guard(requisicao: FastifyRequest, resposta: FastifyReply): Promise<void> {
    const token = tokenDoCookie(requisicao);

    if (token === undefined) {
      await resposta.status(401).send({ erro: "sessao ausente ou invalida" });
      return;
    }

    const sessao = await resolverSessao(token);

    if (sessao === null) {
      // Cookie inutil: limpar evita que o navegador continue reenviando.
      limparCookieSessao(resposta);
      await resposta.status(401).send({ erro: "sessao ausente ou invalida" });
      return;
    }

    if (exigirTotp && !sessao.totpValidado) {
      await resposta.status(403).send({ erro: "segundo fator pendente" });
      return;
    }

    requisicao.sessao = sessao;
  };
}

/** Sessao pos-2FA. E o guard das rotas de negocio. */
export const exigirSessaoCompleta = exigirSessao(true);

/** Sessao parcial: so as rotas que existem para concluir o 2FA. */
export const exigirSessaoParcial = exigirSessao(false);

/** Sessao ja resolvida pelo guard. Lanca se chamada fora dele - erro de codigo. */
export function sessaoDe(requisicao: FastifyRequest): SessaoResolvida {
  const sessao = requisicao.sessao;

  if (sessao === undefined) {
    throw new Error("rota sem guard de sessao");
  }

  return sessao;
}
