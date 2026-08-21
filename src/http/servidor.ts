/**
 * Montagem do servidor HTTP.
 *
 * Tudo que vale para o sistema inteiro esta aqui: cabecalhos de seguranca,
 * limite de corpo, rate limit, defesa de CSRF e o tratador de erro que impede
 * detalhe interno de vazar na resposta.
 */
import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import multipart from "@fastify/multipart";
import estatico from "@fastify/static";
import Fastify, { type FastifyError, type FastifyInstance } from "fastify";
import { resolve } from "node:path";

import { rotasDeAutenticacao } from "../auth/rotas.js";
import { rotasDeConciliacao } from "../conciliacao/rotas.js";
import { ehProducao, env, type Env } from "../config/env.js";

/**
 * 32 KiB. As rotas desta etapa recebem JSON pequeno; upload de extrato entra na
 * Etapa 3 com limite proprio. Corpo grande sem necessidade e so superficie.
 */
const LIMITE_CORPO_BYTES = 32 * 1024;

/** Metodos que mudam estado e, por isso, precisam de checagem de origem. */
const METODOS_MUTANTES = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Apelidos de loopback: mesma maquina, texto diferente na barra do navegador. */
const HOSTS_LOOPBACK = ["localhost", "127.0.0.1", "[::1]"] as const;

/**
 * Origens aceitas em requisicao que muda estado.
 *
 * APP_URL sempre entra. FORA DE PRODUCAO entram tambem os apelidos de loopback
 * na mesma porta: `localhost:3000` e `127.0.0.1:3000` sao a mesma aplicacao, e
 * barrar um deles nao protege ninguem - so faz o desenvolvedor achar que a
 * propria tela e um site atacante.
 *
 * Em producao a lista e exatamente APP_URL mais o que ORIGENS_EXTRA declarar,
 * porque ali host alternativo e decisao de infraestrutura, nao conveniencia.
 */
function montarOrigensPermitidas(configuracao: Env): ReadonlySet<string> {
  const url = new URL(configuracao.APP_URL);
  const origens = new Set<string>([url.origin]);

  if (configuracao.NODE_ENV !== "production" && HOSTS_LOOPBACK.includes(url.hostname as never)) {
    for (const host of HOSTS_LOOPBACK) {
      origens.add(`${url.protocol}//${host}${url.port === "" ? "" : `:${url.port}`}`);
    }
  }

  for (const extra of configuracao.ORIGENS_EXTRA) {
    origens.add(new URL(extra).origin);
  }

  return origens;
}

export async function criarServidor(): Promise<FastifyInstance> {
  const configuracao = env();

  const app = Fastify({
    trustProxy: configuracao.TRUST_PROXY,
    bodyLimit: LIMITE_CORPO_BYTES,
    // Fastify nao envia X-Powered-By; o que sobra e o header Server, que ele
    // tambem nao define. Nada a remover aqui.
    logger: {
      level: ehProducao() ? "info" : "debug",
      // O log estruturado do Fastify inclui headers. Sem esta lista, o cookie
      // de sessao (credencial completa) iria para o arquivo de log.
      redact: {
        paths: [
          "req.headers.cookie",
          "req.headers.authorization",
          "res.headers['set-cookie']",
        ],
        censor: "[REDIGIDO]",
      },
    },
  });

  await app.register(helmet, {
    /*
     * CSP fechada por default e aberta so no que a tela usa, tudo de origem
     * propria. Sem `unsafe-inline`: por isso nao existe <script> nem style
     * inline em public/ - script inline e o que transforma XSS em execucao.
     * Sem CDN: host externo esbarra aqui de proposito.
     */
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'none'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'"],
        connectSrc: ["'self'"],
        imgSrc: ["'self'", "data:"],
        fontSrc: ["'self'"],
        frameAncestors: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'self'"],
      },
    },
    // HSTS so faz sentido sobre HTTPS; em dev http ele nao e enviado.
    hsts: ehProducao() ? { maxAge: 31_536_000, includeSubDomains: true } : false,
    referrerPolicy: { policy: "no-referrer" },
  });

  await app.register(cookie, {
    secret: configuracao.COOKIE_SECRET,
    parseOptions: { path: "/", sameSite: "strict", httpOnly: true, secure: ehProducao() },
  });

  await app.register(rateLimit, {
    max: configuracao.RATE_LIMIT_GLOBAL_MAX,
    timeWindow: configuracao.RATE_LIMIT_JANELA_MINUTOS * 60_000,
    // Sem proxy confiavel, `request.ip` e o IP real do socket. Com TRUST_PROXY
    // ligado sem proxy na frente, qualquer cliente forjaria a chave - por isso
    // o default da variavel e false.
    keyGenerator: (requisicao) => requisicao.ip,
    // O plugin LANCA o que este builder devolver. Tem de ser um Error COM
    // statusCode: objeto simples chega ao setErrorHandler sem status e sai como
    // 500. Com o Error certo, o handler responde 429 no contrato { erro }.
    errorResponseBuilder: (_requisicao, contexto) => {
      const erro = new Error("muitas requisicoes, tente mais tarde") as Error & {
        statusCode: number;
      };
      erro.statusCode = contexto.statusCode ?? 429;

      return erro;
    },
  });

  /**
   * Resposta de rota de autenticacao nao pode ficar em cache: ela carrega
   * cookie de sessao, dados da conta e, no setup do 2FA, o segredo TOTP.
   */
  app.addHook("onSend", async (requisicao, resposta) => {
    if (requisicao.url.startsWith("/auth/")) {
      resposta.header("cache-control", "no-store");
    }
  });

  /**
   * CSRF por checagem de origem.
   *
   * O cookie ja e SameSite=strict, o que sozinho barra o caso classico. Esta e
   * a segunda barreira, para navegador antigo ou cliente que ignore o atributo:
   * requisicao mutante com Origin de outro site e recusada. Origin ausente
   * (curl, app nativo) passa - nao ha cookie sendo anexado automaticamente ali.
   *
   * A allowlist e montada no boot, nao a cada requisicao: comparar contra
   * conjunto fixo evita que a regra dependa de header que o cliente controla.
   */
  const origensPermitidas = montarOrigensPermitidas(configuracao);
  app.log.info({ origens: [...origensPermitidas] }, "origens aceitas em requisicao mutante");

  app.addHook("onRequest", async (requisicao, resposta) => {
    if (!METODOS_MUTANTES.has(requisicao.method)) return;

    const origem = requisicao.headers.origin;
    if (origem === undefined) return;

    if (!origensPermitidas.has(origem)) {
      await resposta.status(403).send({ erro: "origem nao permitida" });
    }
  });

  /**
   * Tratador de erro. O cliente recebe status e um identificador; a causa fica
   * no log do servidor. Stack trace, mensagem do Postgres e caminho de arquivo
   * na resposta entregam o mapa do sistema a quem esta sondando.
   *
   * Precisa vir ANTES das rotas: o Fastify amarra o tratador vigente a cada
   * rota no momento em que ela e registrada. Declarado depois, ele nao pega as
   * rotas ja existentes e o formato padrao do framework vaza no lugar.
   */
  app.setErrorHandler(async (erro: FastifyError, requisicao, resposta) => {
    const status = erro.statusCode ?? 500;

    if (status >= 500) {
      requisicao.log.error({ err: erro, reqId: requisicao.id }, "erro nao tratado");

      await resposta.status(500).send({
        erro: "erro interno",
        id: requisicao.id,
      });
      return;
    }

    // 4xx gerado pelos plugins (rate limit, body limit, JSON malformado).
    requisicao.log.warn({ status, msg: erro.message, reqId: requisicao.id }, "requisicao recusada");

    await resposta.status(status).send({ erro: erro.message });
  });

  /*
   * Upload de extrato. Os tetos vem da configuracao e sao aplicados pelo
   * proprio plugin, ANTES de o arquivo chegar ao parser: limite conferido
   * depois de ler tudo na memoria nao e limite, e relatorio de estrago.
   */
  await app.register(multipart, {
    limits: {
      fileSize: configuracao.UPLOAD_MAX_BYTES,
      files: 1,
      // Campos de texto que acompanham o arquivo (so `origem` e esperado).
      fields: 4,
      fieldSize: 1024,
      headerPairs: 64,
    },
  });

  /*
   * Front minimo (HTML/CSS/JS sem framework) servido pela mesma origem da API.
   * Mesma origem e requisito, nao comodidade: o cookie de sessao e
   * SameSite=Strict, entao front em outro dominio nunca receberia a sessao.
   */
  await app.register(estatico, {
    root: resolve(process.cwd(), "public"),
    index: ["index.html"],
    // Sem listagem de diretorio e sem dotfile: nada de expor o que nao foi
    // deliberadamente publicado.
    list: false,
    dotfiles: "deny",
  });

  app.get("/saude", async () => ({ status: "ok" }));

  await app.register(rotasDeAutenticacao);
  await app.register(rotasDeConciliacao);

  app.setNotFoundHandler(async (_requisicao, resposta) => {
    await resposta.status(404).send({ erro: "rota nao encontrada" });
  });

  return app;
}
