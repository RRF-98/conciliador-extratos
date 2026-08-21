/**
 * Teste de integracao do fluxo de autenticacao, ponta a ponta pelo HTTP.
 *
 * Exercita tambem o CAMINHO NEGATIVO - que e o que prova o controle: sessao
 * ausente, sessao parcial em rota completa, cookie antigo apos rotacao, codigo
 * TOTP reapresentado, token de e-mail reutilizado.
 *
 * Exige Postgres no ar (`npm run db:up`) e migrations aplicadas.
 */
import { randomUUID } from "node:crypto";
import { readdir, readFile, rm } from "node:fs/promises";
import { resolve } from "node:path";

import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const DIRETORIO_EMAILS = resolve(process.cwd(), `tmp/emails-teste-${randomUUID()}`);

// Precisa acontecer ANTES de qualquer chamada a env(), que cacheia o resultado.
// O driver de arquivo e o unico jeito de o teste ler o token que so existe no
// e-mail - o banco guarda apenas o hash.
process.env["MAIL_DRIVER"] = "arquivo";
process.env["MAIL_DIR"] = DIRETORIO_EMAILS;
// O rate limit real (10 por 15 min) barraria o proprio roteiro de teste.
process.env["RATE_LIMIT_AUTH_MAX"] = "500";
process.env["RATE_LIMIT_GLOBAL_MAX"] = "5000";

const { decifrar } = await import("../crypto/aead.js");
const { codigoTotp, passoAtual } = await import("../crypto/totp.js");
const { desconectarPrisma, getPrisma } = await import("../db/prisma.js");
const { criarServidor } = await import("../http/servidor.js");
const { NOME_COOKIE } = await import("./sessao.js");

const prisma = getPrisma();

const sufixo = randomUUID().replace(/-/g, "").slice(0, 12);
const EMAIL = `teste-${sufixo}@exemplo.test`;
const USUARIO = `teste${sufixo}`;
const SENHA = "Conciliador#2026!";

let app: FastifyInstance;

/**
 * E-mail mais recente que carrega um link com token.
 *
 * Nem toda mensagem tem link - a de "alguem tentou cadastrar com seu e-mail",
 * por exemplo, e proposital e deliberadamente sem token.
 */
async function ultimoEmail(): Promise<string> {
  const arquivos = (await readdir(DIRETORIO_EMAILS)).sort().reverse();

  for (const arquivo of arquivos) {
    const corpo = await readFile(resolve(DIRETORIO_EMAILS, arquivo), "utf8");
    if (corpo.includes("token=")) return corpo;
  }

  throw new Error("nenhum e-mail com token foi gravado");
}

/** Extrai o token do link contido no corpo do e-mail. */
function tokenDoEmail(corpo: string): string {
  const achado = /token=([A-Za-z0-9_-]+)/.exec(corpo);

  if (achado?.[1] === undefined) throw new Error("e-mail sem token");

  return achado[1];
}

/** Monta o header Cookie a partir do Set-Cookie da resposta. */
function cookieDe(resposta: { cookies: Array<{ name: string; value: string }> }): string {
  const cookie = resposta.cookies.find((atual) => atual.name === NOME_COOKIE);

  if (cookie === undefined) throw new Error("resposta sem cookie de sessao");

  return `${NOME_COOKIE}=${cookie.value}`;
}

/** Codigo TOTP valido, calculado a partir do segredo cifrado no banco. */
async function codigoAtual(): Promise<string> {
  const usuario = await prisma.user.findUniqueOrThrow({
    where: { email: EMAIL },
    select: { totpSecretCifrado: true },
  });

  if (usuario.totpSecretCifrado === null) throw new Error("segredo TOTP ausente");

  return codigoTotp(decifrar(Buffer.from(usuario.totpSecretCifrado)), passoAtual());
}

beforeAll(async () => {
  app = await criarServidor();
  await app.ready();
});

afterAll(async () => {
  await app.close();

  // A conta de teste some; a trilha de auditoria dela permanece (userId vira
  // NULL por ON DELETE SET NULL), que e exatamente o comportamento desejado.
  await prisma.user.deleteMany({ where: { email: EMAIL } });
  await desconectarPrisma();
  await rm(DIRETORIO_EMAILS, { recursive: true, force: true });
});

describe("registro e verificacao de e-mail", () => {
  it("recusa senha fora da politica", async () => {
    const resposta = await app.inject({
      method: "POST",
      url: "/auth/registro",
      payload: {
        nome: "Fulano de Teste",
        usuario: `${USUARIO}x`,
        email: `outro-${EMAIL}`,
        senha: "curtademais",
        confirmacaoSenha: "curtademais",
      },
    });

    expect(resposta.statusCode).toBe(400);
    expect(resposta.json().erro).toBe("dados invalidos");
  });

  it("recusa confirmacao divergente", async () => {
    const resposta = await app.inject({
      method: "POST",
      url: "/auth/registro",
      payload: {
        nome: "Fulano de Teste",
        usuario: `${USUARIO}y`,
        email: `outro2-${EMAIL}`,
        senha: SENHA,
        confirmacaoSenha: `${SENHA}z`,
      },
    });

    expect(resposta.statusCode).toBe(400);
  });

  it("aceita o cadastro e envia o e-mail de confirmacao", async () => {
    const resposta = await app.inject({
      method: "POST",
      url: "/auth/registro",
      payload: {
        nome: "Fulano de Teste",
        usuario: USUARIO,
        email: EMAIL,
        senha: SENHA,
        confirmacaoSenha: SENHA,
      },
    });

    expect(resposta.statusCode).toBe(202);

    const criado = await prisma.user.findUnique({ where: { email: EMAIL } });
    expect(criado?.emailVerificado).toBe(false);
    // O hash argon2 e o que fica no banco - a senha em claro, nunca.
    expect(criado?.senhaHash.startsWith("$argon2id$")).toBe(true);
    expect(criado?.senhaHash).not.toContain(SENHA);
  });

  it("responde igual quando o e-mail ja existe (sem enumerar conta)", async () => {
    const resposta = await app.inject({
      method: "POST",
      url: "/auth/registro",
      payload: {
        nome: "Outro Nome",
        usuario: `${USUARIO}dup`,
        email: EMAIL,
        senha: SENHA,
        confirmacaoSenha: SENHA,
      },
    });

    expect(resposta.statusCode).toBe(202);
    // Nenhuma conta nova foi criada com o usuario alternativo.
    await expect(
      prisma.user.count({ where: { usuario: `${USUARIO}dup` } }),
    ).resolves.toBe(0);
  });

  it("nao deixa entrar antes de confirmar o e-mail", async () => {
    const resposta = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { identificador: EMAIL, senha: SENHA },
    });

    expect(resposta.statusCode).toBe(403);
  });

  it("confirma o e-mail com o token do link e recusa o reuso", async () => {
    const token = tokenDoEmail(await ultimoEmail());

    const primeira = await app.inject({
      method: "GET",
      url: `/auth/verificar-email?token=${token}`,
    });
    expect(primeira.statusCode).toBe(200);

    const segunda = await app.inject({
      method: "GET",
      url: `/auth/verificar-email?token=${token}`,
    });
    expect(segunda.statusCode).toBe(400);
  });
});

describe("login", () => {
  it("recusa senha errada com a mesma mensagem de usuario inexistente", async () => {
    const senhaErrada = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { identificador: EMAIL, senha: `${SENHA}errado` },
    });

    const inexistente = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { identificador: `nao-existe-${sufixo}@exemplo.test`, senha: SENHA },
    });

    expect(senhaErrada.statusCode).toBe(401);
    expect(inexistente.statusCode).toBe(401);
    expect(senhaErrada.json()).toEqual(inexistente.json());
    expect(senhaErrada.cookies).toHaveLength(0);
  });

  it("aceita a senha correta e devolve sessao parcial", async () => {
    const resposta = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { identificador: EMAIL, senha: SENHA },
    });

    expect(resposta.statusCode).toBe(200);
    expect(resposta.json().proximoPasso).toBe("configurar_2fa");

    const cookie = resposta.cookies.find((atual) => atual.name === NOME_COOKIE);
    expect(cookie?.httpOnly).toBe(true);
    expect(cookie?.sameSite?.toLowerCase()).toBe("strict");

    // Sessao parcial nao vale como sessao: nao abre rota do sistema.
    const eu = await app.inject({
      method: "GET",
      url: "/auth/eu",
      headers: { cookie: cookieDe(resposta) },
    });

    expect(eu.statusCode).toBe(403);
  });

  it("aceita login pelo nome de usuario", async () => {
    const resposta = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { identificador: USUARIO, senha: SENHA },
    });

    expect(resposta.statusCode).toBe(200);
  });

  it("publica os headers de rate limit nas rotas de credencial", async () => {
    const resposta = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { identificador: EMAIL, senha: SENHA },
    });

    expect(resposta.headers["x-ratelimit-limit"]).toBeDefined();
  });
});

describe("segundo fator", () => {
  let cookieParcial = "";
  let cookieCompleto = "";
  let codigosRecuperacao: string[] = [];

  it("emite o segredo TOTP para a sessao parcial", async () => {
    const login = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { identificador: EMAIL, senha: SENHA },
    });
    cookieParcial = cookieDe(login);

    const setup = await app.inject({
      method: "POST",
      url: "/auth/2fa/setup",
      headers: { cookie: cookieParcial },
    });

    expect(setup.statusCode).toBe(200);
    expect(setup.headers["cache-control"]).toBe("no-store");
    expect(setup.json().uri.startsWith("otpauth://totp/")).toBe(true);

    // O que fica no banco e o blob cifrado, nao o segredo.
    const usuario = await prisma.user.findUniqueOrThrow({ where: { email: EMAIL } });
    expect(usuario.totpSecretCifrado).not.toBeNull();
    expect(Buffer.from(usuario.totpSecretCifrado ?? []).toString("utf8")).not.toContain(
      setup.json().segredoBase32,
    );
  });

  it("recusa codigo errado", async () => {
    const resposta = await app.inject({
      method: "POST",
      url: "/auth/2fa/ativar",
      headers: { cookie: cookieParcial },
      payload: { codigo: "000000" },
    });

    // 000000 tem chance de 1 em 1e6 de ser o codigo certo; se falhar aqui,
    // rode de novo antes de suspeitar do controle.
    expect(resposta.statusCode).toBe(401);
  });

  it("ativa o 2FA, entrega codigos de recuperacao e ROTACIONA a sessao", async () => {
    const resposta = await app.inject({
      method: "POST",
      url: "/auth/2fa/ativar",
      headers: { cookie: cookieParcial },
      payload: { codigo: await codigoAtual() },
    });

    expect(resposta.statusCode).toBe(200);
    codigosRecuperacao = resposta.json().codigosRecuperacao;
    expect(codigosRecuperacao).toHaveLength(10);

    cookieCompleto = cookieDe(resposta);
    expect(cookieCompleto).not.toBe(cookieParcial);

    const eu = await app.inject({
      method: "GET",
      url: "/auth/eu",
      headers: { cookie: cookieCompleto },
    });

    expect(eu.statusCode).toBe(200);
    expect(eu.json().email).toBe(EMAIL);
    expect(eu.json().totpAtivo).toBe(true);

    // O cookie de antes da rotacao nao vale mais (session fixation).
    const antigo = await app.inject({
      method: "GET",
      url: "/auth/eu",
      headers: { cookie: cookieParcial },
    });

    expect(antigo.statusCode).toBe(401);
  });

  it("recusa o mesmo codigo TOTP uma segunda vez (anti-replay)", async () => {
    const login = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { identificador: EMAIL, senha: SENHA },
    });

    expect(login.json().proximoPasso).toBe("informar_2fa");

    const resposta = await app.inject({
      method: "POST",
      url: "/auth/2fa/verificar",
      headers: { cookie: cookieDe(login) },
      payload: { codigo: await codigoAtual() },
    });

    expect(resposta.statusCode).toBe(401);
    expect(resposta.json().erro).toBe("codigo ja utilizado");
  });

  it("aceita codigo de recuperacao e o queima", async () => {
    const login = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { identificador: EMAIL, senha: SENHA },
    });

    const codigo = codigosRecuperacao[0];
    expect(codigo).toBeDefined();

    const primeira = await app.inject({
      method: "POST",
      url: "/auth/2fa/recuperacao",
      headers: { cookie: cookieDe(login) },
      payload: { codigo },
    });
    expect(primeira.statusCode).toBe(200);

    const outroLogin = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { identificador: EMAIL, senha: SENHA },
    });

    const segunda = await app.inject({
      method: "POST",
      url: "/auth/2fa/recuperacao",
      headers: { cookie: cookieDe(outroLogin) },
      payload: { codigo },
    });

    expect(segunda.statusCode).toBe(401);
  });

  it("logout revoga a sessao", async () => {
    const saida = await app.inject({
      method: "POST",
      url: "/auth/logout",
      headers: { cookie: cookieCompleto },
    });

    expect(saida.statusCode).toBe(204);

    const eu = await app.inject({
      method: "GET",
      url: "/auth/eu",
      headers: { cookie: cookieCompleto },
    });

    expect(eu.statusCode).toBe(401);
  });
});

describe("controles de borda", () => {
  it("nega rota autenticada sem cookie", async () => {
    const resposta = await app.inject({ method: "GET", url: "/auth/eu" });
    expect(resposta.statusCode).toBe(401);
  });

  it("nega cookie com assinatura invalida", async () => {
    const resposta = await app.inject({
      method: "GET",
      url: "/auth/eu",
      headers: { cookie: `${NOME_COOKIE}=valor-forjado.assinatura-falsa` },
    });

    expect(resposta.statusCode).toBe(401);
  });

  it("aceita apelido de loopback como mesma origem fora de producao", async () => {
    // localhost e 127.0.0.1 sao a mesma aplicacao. Barrar um deles nao protege
    // ninguem - so faz a propria tela parecer um site atacante.
    const resposta = await app.inject({
      method: "POST",
      url: "/auth/login",
      headers: { origin: "http://127.0.0.1:3000" },
      payload: { identificador: EMAIL, senha: SENHA },
    });

    expect(resposta.statusCode).not.toBe(403);
  });

  it("recusa requisicao mutante com Origin de outro site (CSRF)", async () => {
    const resposta = await app.inject({
      method: "POST",
      url: "/auth/login",
      headers: { origin: "https://site-do-atacante.example" },
      payload: { identificador: EMAIL, senha: SENHA },
    });

    expect(resposta.statusCode).toBe(403);
  });

  it("nao vaza detalhe interno em rota inexistente", async () => {
    const resposta = await app.inject({ method: "GET", url: "/nao-existe" });

    expect(resposta.statusCode).toBe(404);
    expect(resposta.json()).toEqual({ erro: "rota nao encontrada" });
  });

  it("responde ao healthcheck sem exigir sessao", async () => {
    const resposta = await app.inject({ method: "GET", url: "/saude" });

    expect(resposta.statusCode).toBe(200);
    expect(resposta.json()).toEqual({ status: "ok" });
  });
});

describe("camada 4 - bloqueio e alerta", () => {
  // Conta propria: o roteiro queima dezenas de tentativas e nao pode contaminar
  // o contador de falhas do usuario usado nos outros testes.
  const emailAlvo = `bloqueio-${sufixo}@exemplo.test`;

  it("bloqueia a conta apos a rajada e alerta na trilha", async () => {
    const { hashDeSenha } = await import("../crypto/senha.js");

    await prisma.user.create({
      data: {
        email: emailAlvo,
        usuario: `bloq${sufixo}`,
        nome: "Alvo de Rajada",
        senhaHash: await hashDeSenha(SENHA),
        emailVerificado: true,
      },
    });

    const limite = Number(process.env["BLOQUEIO_FALHAS_POR_CONTA"] ?? 10);

    for (let tentativa = 0; tentativa < limite; tentativa += 1) {
      const falha = await app.inject({
        method: "POST",
        url: "/auth/login",
        payload: { identificador: emailAlvo, senha: `${SENHA}errado` },
      });

      expect(falha.statusCode).toBe(401);
    }

    // Com a SENHA CERTA: o 423 prova que o bloqueio nega mesmo credencial valida.
    const bloqueado = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { identificador: emailAlvo, senha: SENHA },
    });

    expect(bloqueado.statusCode).toBe(423);
    expect(bloqueado.cookies).toHaveLength(0);

    const alertas = await prisma.auditLog.count({
      where: { acao: "ALERTA_SEGURANCA", alvo: emailAlvo },
    });
    expect(alertas).toBeGreaterThan(0);

    const bloqueios = await prisma.auditLog.count({
      where: { acao: "LOGIN_BLOQUEADO", alvo: emailAlvo },
    });
    expect(bloqueios).toBe(1);
  });

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { email: emailAlvo } });
  });
});

describe("reset de senha", () => {
  it("responde igual para e-mail existente e inexistente", async () => {
    const existente = await app.inject({
      method: "POST",
      url: "/auth/senha/esqueci",
      payload: { email: EMAIL },
    });

    const inexistente = await app.inject({
      method: "POST",
      url: "/auth/senha/esqueci",
      payload: { email: `nao-existe-${sufixo}@exemplo.test` },
    });

    expect(existente.statusCode).toBe(202);
    expect(inexistente.statusCode).toBe(202);
    expect(existente.json()).toEqual(inexistente.json());
  });

  it("troca a senha pelo link e derruba as sessoes existentes", async () => {
    const login = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { identificador: EMAIL, senha: SENHA },
    });
    const cookieAntes = cookieDe(login);

    await app.inject({
      method: "POST",
      url: "/auth/senha/esqueci",
      payload: { email: EMAIL },
    });

    const token = tokenDoEmail(await ultimoEmail());
    const novaSenha = `${SENHA}-nova`;

    const troca = await app.inject({
      method: "POST",
      url: "/auth/senha/redefinir",
      payload: { token, senha: novaSenha, confirmacaoSenha: novaSenha },
    });
    expect(troca.statusCode).toBe(200);

    // Sessao aberta antes da troca morre junto com a senha antiga.
    const antiga = await app.inject({
      method: "POST",
      url: "/auth/2fa/setup",
      headers: { cookie: cookieAntes },
    });
    expect(antiga.statusCode).toBe(401);

    // Senha velha nao entra mais; a nova entra.
    const comAntiga = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { identificador: EMAIL, senha: SENHA },
    });
    expect(comAntiga.statusCode).toBe(401);

    const comNova = await app.inject({
      method: "POST",
      url: "/auth/login",
      payload: { identificador: EMAIL, senha: novaSenha },
    });
    expect(comNova.statusCode).toBe(200);

    // Token de reset e de uso unico.
    const reuso = await app.inject({
      method: "POST",
      url: "/auth/senha/redefinir",
      payload: { token, senha: novaSenha, confirmacaoSenha: novaSenha },
    });
    expect(reuso.statusCode).toBe(400);
  });
});
