/**
 * Rotas de autenticacao.
 *
 * Este arquivo so traduz HTTP: valida o corpo, chama o servico e escolhe status
 * e cookie. Nenhuma decisao de seguranca e tomada aqui - se uma regra estiver
 * aqui e nao no servico, ela nao existe para quem chamar o servico direto.
 *
 * Convencao de status:
 *   202  operacao aceita com resposta deliberadamente vaga (registro, reset)
 *   401  nao autenticado / credencial invalida
 *   403  autenticado mas sem o estagio necessario (2FA pendente, e-mail nao
 *        confirmado)
 *   423  conta sob bloqueio temporario
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ZodTypeAny, z } from "zod";

import { env } from "../config/env.js";
import type { OrigemRequisicao } from "../audit/log.js";
import {
  ativarTotp,
  iniciarConfiguracaoTotp,
  login,
  logout,
  redefinirSenha,
  registrar,
  solicitarResetDeSenha,
  usarCodigoRecuperacao,
  verificarEmail,
  verificarTotp,
  type SessaoEmitida,
} from "./servico.js";
import { exigirSessao, sessaoDe } from "./guardas.js";
import { definirCookieSessao, limparCookieSessao } from "./sessao.js";
import {
  schemaCodigoRecuperacao,
  schemaCodigoTotp,
  schemaEsqueciSenha,
  schemaLogin,
  schemaRedefinirSenha,
  schemaRegistro,
  schemaTokenQuery,
} from "./validacao.js";

/** Mensagem unica de credencial invalida - nunca diz qual metade errou. */
const CREDENCIAL_INVALIDA = "identificador ou senha invalidos";

function origemDe(requisicao: FastifyRequest): OrigemRequisicao {
  return { ip: requisicao.ip, userAgent: requisicao.headers["user-agent"] };
}

/**
 * Valida o payload. Devolve `undefined` e ja responde 400 quando invalido.
 *
 * O detalhe (campo + motivo) volta ao cliente de proposito: e a regra de
 * formato que o proprio cliente precisa cumprir, nao informacao interna. Erro
 * de banco, stack trace e afins seguem fora da resposta (ver http/servidor.ts).
 */
function validar<T extends ZodTypeAny>(
  schema: T,
  dados: unknown,
  resposta: FastifyReply,
): z.infer<T> | undefined {
  const resultado = schema.safeParse(dados);

  if (!resultado.success) {
    void resposta.status(400).send({
      erro: "dados invalidos",
      campos: resultado.error.issues.map((problema) => ({
        campo: problema.path.join(".") || "(raiz)",
        motivo: problema.message,
      })),
    });

    return undefined;
  }

  return resultado.data;
}

function aplicarSessao(resposta: FastifyReply, sessao: SessaoEmitida): void {
  definirCookieSessao(resposta, sessao.token, sessao.expiraEm);
}

export async function rotasDeAutenticacao(app: FastifyInstance): Promise<void> {
  const configuracao = env();

  /** Rate limit apertado das rotas que aceitam credencial. */
  const limiteAuth = {
    rateLimit: {
      max: configuracao.RATE_LIMIT_AUTH_MAX,
      timeWindow: configuracao.RATE_LIMIT_JANELA_MINUTOS * 60_000,
    },
  };

  app.post("/auth/registro", { config: limiteAuth }, async (requisicao, resposta) => {
    const dados = validar(schemaRegistro, requisicao.body, resposta);
    if (dados === undefined) return;

    await registrar(dados, origemDe(requisicao));

    // Mesma resposta com ou sem conta existente: senao a rota vira consulta de
    // "este e-mail ja e cadastrado?".
    await resposta.status(202).send({
      mensagem: "Se os dados estiverem disponiveis, enviaremos um e-mail de confirmacao.",
    });
  });

  app.get("/auth/verificar-email", { config: limiteAuth }, async (requisicao, resposta) => {
    const dados = validar(schemaTokenQuery, requisicao.query, resposta);
    if (dados === undefined) return;

    const ok = await verificarEmail(dados.token, origemDe(requisicao));

    if (!ok) {
      await resposta.status(400).send({ erro: "token invalido, expirado ou ja utilizado" });
      return;
    }

    await resposta.send({ mensagem: "E-mail confirmado. Ja pode fazer login." });
  });

  app.post("/auth/login", { config: limiteAuth }, async (requisicao, resposta) => {
    const dados = validar(schemaLogin, requisicao.body, resposta);
    if (dados === undefined) return;

    const resultado = await login(dados, origemDe(requisicao));

    switch (resultado.estado) {
      case "credenciais_invalidas":
        await resposta.status(401).send({ erro: CREDENCIAL_INVALIDA });
        return;

      case "conta_bloqueada":
        await resposta.status(423).send({
          erro: "conta temporariamente bloqueada por excesso de tentativas",
          minutos: configuracao.BLOQUEIO_JANELA_MINUTOS,
        });
        return;

      case "email_nao_verificado":
        await resposta.status(403).send({ erro: "confirme seu e-mail antes de entrar" });
        return;

      case "totp_pendente_configuracao":
        aplicarSessao(resposta, resultado.sessao);
        await resposta.send({ proximoPasso: "configurar_2fa" });
        return;

      case "totp_requerido":
        aplicarSessao(resposta, resultado.sessao);
        await resposta.send({ proximoPasso: "informar_2fa" });
        return;
    }
  });

  // A sessao parcial basta aqui: o objetivo destas rotas e justamente concluir
  // o segundo fator.
  const sessaoParcial = { preHandler: exigirSessao(false), config: limiteAuth };

  app.post("/auth/2fa/setup", sessaoParcial, async (requisicao, resposta) => {
    const dados = await iniciarConfiguracaoTotp(sessaoDe(requisicao));

    if (dados === null) {
      await resposta.status(409).send({ erro: "segundo fator ja esta ativo" });
      return;
    }

    // O corpo carrega o segredo em claro. Nao pode ficar em cache de proxy nem
    // no historico do navegador.
    await resposta.header("cache-control", "no-store").send(dados);
  });

  app.post("/auth/2fa/ativar", sessaoParcial, async (requisicao, resposta) => {
    const dados = validar(schemaCodigoTotp, requisicao.body, resposta);
    if (dados === undefined) return;

    const resultado = await ativarTotp(sessaoDe(requisicao), dados.codigo, origemDe(requisicao));

    switch (resultado.estado) {
      case "ja_ativo":
        await resposta.status(409).send({ erro: "segundo fator ja esta ativo" });
        return;

      case "invalido":
        await resposta.status(401).send({ erro: "codigo invalido" });
        return;

      case "reutilizado":
        await resposta.status(401).send({ erro: "codigo ja utilizado" });
        return;

      case "ok":
        aplicarSessao(resposta, resultado.sessao);
        await resposta.header("cache-control", "no-store").send({
          mensagem: "Segundo fator ativado. Guarde os codigos de recuperacao: eles nao serao exibidos de novo.",
          codigosRecuperacao: resultado.codigosRecuperacao,
        });
        return;
    }
  });

  app.post("/auth/2fa/verificar", sessaoParcial, async (requisicao, resposta) => {
    const dados = validar(schemaCodigoTotp, requisicao.body, resposta);
    if (dados === undefined) return;

    const resultado = await verificarTotp(sessaoDe(requisicao), dados.codigo, origemDe(requisicao));

    if (resultado.estado !== "ok") {
      await resposta.status(401).send({
        erro: resultado.estado === "reutilizado" ? "codigo ja utilizado" : "codigo invalido",
      });
      return;
    }

    aplicarSessao(resposta, resultado.sessao);
    await resposta.send({ mensagem: "Autenticado." });
  });

  app.post("/auth/2fa/recuperacao", sessaoParcial, async (requisicao, resposta) => {
    const dados = validar(schemaCodigoRecuperacao, requisicao.body, resposta);
    if (dados === undefined) return;

    const resultado = await usarCodigoRecuperacao(
      sessaoDe(requisicao),
      dados.codigo,
      origemDe(requisicao),
    );

    if (resultado.estado !== "ok") {
      await resposta.status(401).send({ erro: "codigo de recuperacao invalido ou ja usado" });
      return;
    }

    aplicarSessao(resposta, resultado.sessao);
    await resposta.send({
      mensagem: "Autenticado por codigo de recuperacao. Reconfigure o aplicativo autenticador.",
    });
  });

  app.post(
    "/auth/logout",
    { preHandler: exigirSessao(false) },
    async (requisicao, resposta) => {
      await logout(sessaoDe(requisicao), origemDe(requisicao));
      limparCookieSessao(resposta);

      await resposta.status(204).send();
    },
  );

  app.get("/auth/eu", { preHandler: exigirSessao() }, async (requisicao, resposta) => {
    const { usuario } = sessaoDe(requisicao);

    await resposta.send({
      id: usuario.id,
      nome: usuario.nome,
      usuario: usuario.usuario,
      email: usuario.email,
      totpAtivo: usuario.totpAtivo,
    });
  });

  app.post("/auth/senha/esqueci", { config: limiteAuth }, async (requisicao, resposta) => {
    const dados = validar(schemaEsqueciSenha, requisicao.body, resposta);
    if (dados === undefined) return;

    await solicitarResetDeSenha(dados.email, origemDe(requisicao));

    await resposta.status(202).send({
      mensagem: "Se houver conta para este e-mail, enviaremos o link de redefinicao.",
    });
  });

  app.post("/auth/senha/redefinir", { config: limiteAuth }, async (requisicao, resposta) => {
    const dados = validar(schemaRedefinirSenha, requisicao.body, resposta);
    if (dados === undefined) return;

    const ok = await redefinirSenha(dados.token, dados.senha, origemDe(requisicao));

    if (!ok) {
      await resposta.status(400).send({ erro: "token invalido, expirado ou ja utilizado" });
      return;
    }

    // A troca derrubou todas as sessoes, inclusive a deste navegador.
    limparCookieSessao(resposta);
    await resposta.send({ mensagem: "Senha alterada. Entre novamente." });
  });
}
