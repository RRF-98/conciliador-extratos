/**
 * Regras de autenticacao. As rotas (auth/rotas.ts) so traduzem HTTP; a decisao
 * de seguranca mora aqui.
 *
 * Principios aplicados em todo o arquivo:
 *
 *  - Resposta uniforme onde a diferenca enumeraria contas (registro, reset,
 *    login). "E-mail nao existe" e "senha errada" saem iguais e no mesmo tempo.
 *  - Fail closed: qualquer duvida nega. Nao ha caminho em que erro de checagem
 *    resulte em sessao criada.
 *  - Nada de segredo em log ou em auditoria: token, senha, segredo TOTP e
 *    codigo de recuperacao nunca saem daqui, exceto na resposta HTTP direta ao
 *    dono da conta.
 *  - Operacao que toca duas tabelas roda em transacao.
 */
import { env } from "../config/env.js";
import { getPrisma } from "../db/prisma.js";
import { registrarAuditoria, type OrigemRequisicao } from "../audit/log.js";
import { avaliarGatilhosDeLogin, contaBloqueada } from "../seguranca/alerta.js";
import { cifrar, decifrar } from "../crypto/aead.js";
import { conferirSenha, hashDeSenha, queimarTempoDeVerificacao } from "../crypto/senha.js";
import {
  QTD_CODIGOS_RECUPERACAO,
  gerarCodigoRecuperacao,
  gerarTokenOpaco,
  hashDeToken,
  normalizarCodigoRecuperacao,
} from "../crypto/tokens.js";
import {
  PASSO_SEGUNDOS,
  gerarSegredoTotp,
  paraBase32,
  uriOtpauth,
  validarTotp,
} from "../crypto/totp.js";
import { enviarEmail } from "../mail/mailer.js";
import {
  criarSessao,
  revogarSessao,
  revogarSessoesDoUsuario,
  type SessaoResolvida,
} from "./sessao.js";
import type { DadosLogin, DadosRegistro } from "./validacao.js";

export interface SessaoEmitida {
  token: string;
  expiraEm: Date;
}

export type ResultadoLogin =
  | { estado: "credenciais_invalidas" }
  | { estado: "conta_bloqueada" }
  | { estado: "email_nao_verificado" }
  | { estado: "totp_pendente_configuracao"; sessao: SessaoEmitida }
  | { estado: "totp_requerido"; sessao: SessaoEmitida };

export type ResultadoTotp =
  | { estado: "invalido" }
  | { estado: "reutilizado" }
  | { estado: "ok"; sessao: SessaoEmitida };

/** Link de verificacao/reset montado sobre APP_URL. */
function montarLink(caminho: string, token: string): string {
  const url = new URL(caminho, env().APP_URL);
  url.searchParams.set("token", token);
  return url.toString();
}

/** Cria token de uso unico e devolve o valor em claro (unica vez que existe). */
async function criarTokenDeUsoUnico(
  userId: string,
  tipo: "VERIFICACAO_EMAIL" | "RESET_SENHA",
  ttlMinutos: number,
): Promise<string> {
  const token = gerarTokenOpaco();

  await getPrisma().token.create({
    data: {
      tokenHash: hashDeToken(token),
      tipo,
      userId,
      expiraEm: new Date(Date.now() + ttlMinutos * 60_000),
    },
  });

  return token;
}

/**
 * Promove sessao parcial em completa ROTACIONANDO o token: revoga a antiga e
 * cria outra. O identificador visto antes do 2FA deixa de valer.
 */
async function promoverSessao(
  sessao: SessaoResolvida,
  origem: OrigemRequisicao,
): Promise<SessaoEmitida> {
  await revogarSessao(sessao.id);

  return criarSessao(sessao.usuario.id, {
    parcial: false,
    ip: origem.ip,
    userAgent: origem.userAgent,
    rotacionadaDeId: sessao.id,
  });
}

// ---------------------------------------------------------------------------
// Registro e verificacao de e-mail
// ---------------------------------------------------------------------------

/**
 * Cria a conta. NAO informa ao chamador se o e-mail ja existia - a rota devolve
 * a mesma resposta nos dois casos. Quando ja existe, quem recebe o aviso e o
 * dono do e-mail, nao quem tentou cadastrar.
 */
export async function registrar(dados: DadosRegistro, origem: OrigemRequisicao): Promise<void> {
  const prisma = getPrisma();

  const existente = await prisma.user.findFirst({
    where: { OR: [{ email: dados.email }, { usuario: dados.usuario }] },
    select: { id: true, email: true },
  });

  if (existente !== null) {
    // Queima o mesmo tempo do argon2 do caminho de criacao. Sem isso, cadastro
    // com e-mail existente responde em ~5 ms e com e-mail novo em ~80 ms: a
    // resposta e identica, mas o cronometro entrega quem ja e cliente.
    await queimarTempoDeVerificacao(dados.senha);

    await registrarAuditoria({
      acao: "REGISTRO",
      alvo: dados.email,
      ip: origem.ip,
      userAgent: origem.userAgent,
      metadata: { duplicado: true },
    });

    // So avisa se o conflito for do proprio e-mail; conflito de nome de usuario
    // nao pode gerar mensagem para o dono de outro endereco.
    if (existente.email === dados.email) {
      await enviarEmail({
        para: dados.email,
        assunto: "Tentativa de cadastro com seu e-mail",
        texto:
          "Alguem tentou criar uma conta no Conciliador com este e-mail.\n" +
          "Se foi voce, use a opcao de recuperar senha. Se nao foi, ignore.",
      });
    }

    return;
  }

  const senhaHash = await hashDeSenha(dados.senha);
  const token = gerarTokenOpaco();
  const ttl = env().TOKEN_EMAIL_TTL_MINUTOS;

  // Transacao: usuario sem token de verificacao nasceria inutilizavel.
  const usuarioCriado = await prisma.$transaction(async (tx) => {
    const criado = await tx.user.create({
      data: {
        email: dados.email,
        usuario: dados.usuario,
        nome: dados.nome,
        senhaHash,
      },
      select: { id: true },
    });

    await tx.token.create({
      data: {
        tokenHash: hashDeToken(token),
        tipo: "VERIFICACAO_EMAIL",
        userId: criado.id,
        expiraEm: new Date(Date.now() + ttl * 60_000),
      },
    });

    return criado;
  });

  await registrarAuditoria({
    acao: "REGISTRO",
    userId: usuarioCriado.id,
    alvo: dados.email,
    ip: origem.ip,
    userAgent: origem.userAgent,
  });

  await enviarEmail({
    para: dados.email,
    assunto: "Confirme seu e-mail no Conciliador",
    texto:
      `Ola, ${dados.nome}.\n\nConfirme seu e-mail para ativar a conta:\n` +
      `${montarLink("/auth/verificar-email", token)}\n\n` +
      `O link vale ${ttl} minutos.`,
  });
}

/** Consome o token de verificacao. Uso unico e com prazo. */
export async function verificarEmail(token: string, origem: OrigemRequisicao): Promise<boolean> {
  const prisma = getPrisma();

  const registro = await prisma.token.findUnique({
    where: { tokenHash: hashDeToken(token) },
    select: { id: true, tipo: true, userId: true, expiraEm: true, usadoEm: true },
  });

  if (registro === null) return false;
  if (registro.tipo !== "VERIFICACAO_EMAIL") return false;
  if (registro.usadoEm !== null) return false;
  if (registro.expiraEm.getTime() <= Date.now()) return false;

  // updateMany com `usadoEm: null` no filtro: se duas requisicoes chegarem
  // juntas, apenas uma marca o token (count === 1) e a outra nao verifica nada.
  const consumo = await prisma.$transaction(async (tx) => {
    const marcado = await tx.token.updateMany({
      where: { id: registro.id, usadoEm: null },
      data: { usadoEm: new Date() },
    });

    if (marcado.count === 0) return false;

    await tx.user.update({
      where: { id: registro.userId },
      data: { emailVerificado: true },
    });

    return true;
  });

  if (!consumo) return false;

  await registrarAuditoria({
    acao: "EMAIL_VERIFICADO",
    userId: registro.userId,
    ip: origem.ip,
    userAgent: origem.userAgent,
  });

  return true;
}

// ---------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------

export async function login(
  dados: DadosLogin,
  origem: OrigemRequisicao,
): Promise<ResultadoLogin> {
  const prisma = getPrisma();

  const usuario = await prisma.user.findFirst({
    where: { OR: [{ email: dados.identificador }, { usuario: dados.identificador }] },
    select: {
      id: true,
      email: true,
      senhaHash: true,
      emailVerificado: true,
      totpAtivo: true,
      desativadoEm: true,
    },
  });

  // Conta inexistente ou desativada: mesmo custo de CPU do caminho real, para
  // nao entregar a existencia da conta por diferenca de tempo.
  if (usuario === null || usuario.desativadoEm !== null) {
    await queimarTempoDeVerificacao(dados.senha);
    await registrarAuditoria({
      acao: "LOGIN_FALHA",
      alvo: dados.identificador,
      ip: origem.ip,
      userAgent: origem.userAgent,
    });
    await avaliarGatilhosDeLogin(dados.identificador, origem);

    return { estado: "credenciais_invalidas" };
  }

  // A contagem de falhas e sempre pelo e-mail canonico: senao, alternar entre
  // e-mail e nome de usuario dobraria o numero de tentativas antes do bloqueio.
  const alvo = usuario.email;
  const senhaConfere = await conferirSenha(usuario.senhaHash, dados.senha);

  if (!senhaConfere) {
    await registrarAuditoria({
      acao: "LOGIN_FALHA",
      userId: usuario.id,
      alvo,
      ip: origem.ip,
      userAgent: origem.userAgent,
    });
    await avaliarGatilhosDeLogin(alvo, origem);

    return { estado: "credenciais_invalidas" };
  }

  // Bloqueio so e revelado DEPOIS de a senha conferir. Antes disso a resposta
  // seria um oraculo: "esta conta existe e esta sob ataque".
  if (await contaBloqueada(alvo)) {
    await registrarAuditoria({
      acao: "LOGIN_BLOQUEADO",
      userId: usuario.id,
      alvo,
      ip: origem.ip,
      userAgent: origem.userAgent,
    });

    return { estado: "conta_bloqueada" };
  }

  if (!usuario.emailVerificado) {
    await registrarAuditoria({
      acao: "LOGIN_EMAIL_NAO_VERIFICADO",
      userId: usuario.id,
      alvo,
      ip: origem.ip,
      userAgent: origem.userAgent,
    });

    return { estado: "email_nao_verificado" };
  }

  const sessao = await criarSessao(usuario.id, {
    parcial: true,
    ip: origem.ip,
    userAgent: origem.userAgent,
  });

  await registrarAuditoria({
    acao: "LOGIN_OK",
    userId: usuario.id,
    alvo,
    ip: origem.ip,
    userAgent: origem.userAgent,
    metadata: { estagio: "parcial" },
  });

  return usuario.totpAtivo
    ? { estado: "totp_requerido", sessao }
    : { estado: "totp_pendente_configuracao", sessao };
}

// ---------------------------------------------------------------------------
// Segundo fator
// ---------------------------------------------------------------------------

/**
 * Gera (ou regenera) o segredo TOTP de quem ainda nao ativou o 2FA.
 *
 * A resposta contem o segredo em claro - e a unica forma de o autenticador
 * receber a chave. Por isso a rota exige sessao (ainda que parcial) e o valor
 * nunca vai para log nem auditoria.
 */
export async function iniciarConfiguracaoTotp(
  sessao: SessaoResolvida,
): Promise<{ segredoBase32: string; uri: string } | null> {
  if (sessao.usuario.totpAtivo) return null;

  const segredo = gerarSegredoTotp();

  await getPrisma().user.update({
    where: { id: sessao.usuario.id },
    // Uint8Array e nao Buffer: o tipo de coluna Bytes exige ArrayBuffer proprio,
    // e Buffer aceita SharedArrayBuffer no tipo.
    data: { totpSecretCifrado: new Uint8Array(cifrar(segredo)) },
  });

  return {
    segredoBase32: paraBase32(segredo),
    uri: uriOtpauth(segredo, sessao.usuario.email, env().TOTP_EMISSOR),
  };
}

/** Recupera o segredo decifrado. `null` se ausente ou corrompido. */
function segredoDe(sessao: SessaoResolvida): Buffer | null {
  const cifrado = sessao.usuario.totpSecretCifrado;
  if (cifrado === null) return null;

  try {
    return decifrar(Buffer.from(cifrado));
  } catch (erro: unknown) {
    // Chave trocada ou linha adulterada. Nao ha caminho de fallback: negar.
    const motivo = erro instanceof Error ? erro.message : String(erro);
    console.error(`[auth] segredo TOTP ilegivel para a sessao ${sessao.id}: ${motivo}`);
    return null;
  }
}

/**
 * Confere que o passo ja nao foi consumido por este usuario.
 *
 * Um codigo TOTP vale 30 segundos; sem esta checagem, quem interceptar o codigo
 * (ombro, phishing em tempo real) o reapresenta dentro da janela. O passo
 * consumido fica na trilha - que e append-only, entao nao da para apagar.
 *
 * Limite conhecido: duas requisicoes com o MESMO codigo, disparadas no mesmo
 * milissegundo por sessoes parciais diferentes, podem passar as duas. O rate
 * limit da rota (RATE_LIMIT_AUTH_MAX) e o que estreita essa fresta.
 */
async function passoJaUsado(userId: string, passo: number): Promise<boolean> {
  // Recorte de tempo: um passo so pode ter sido consumido dentro da janela de
  // validade dele. Sem o recorte, a consulta varre a trilha inteira - que cresce
  // para sempre - a cada verificacao de 2FA.
  const margemMs = (env().TOTP_JANELA_PASSOS + 2) * PASSO_SEGUNDOS * 1000;

  const encontrado = await getPrisma().auditLog.findFirst({
    where: {
      userId,
      quando: { gte: new Date(Date.now() - margemMs) },
      // TOTP_ATIVADO tambem consome um passo. Olhar so para TOTP_OK deixaria o
      // primeiro codigo - o da ativacao - valido por mais 30 segundos.
      acao: { in: ["TOTP_OK", "TOTP_ATIVADO"] },
      metadata: { path: ["passo"], equals: passo },
    },
    select: { id: true },
  });

  return encontrado !== null;
}

async function consumirCodigoTotp(
  sessao: SessaoResolvida,
  codigo: string,
  origem: OrigemRequisicao,
  acaoSucesso: "TOTP_OK" | "TOTP_ATIVADO",
): Promise<ResultadoTotp> {
  const segredo = segredoDe(sessao);

  if (segredo === null) {
    await registrarAuditoria({
      acao: "TOTP_FALHA",
      userId: sessao.usuario.id,
      ip: origem.ip,
      userAgent: origem.userAgent,
      metadata: { motivo: "segredo_ausente" },
    });

    return { estado: "invalido" };
  }

  const passo = validarTotp(segredo, codigo, env().TOTP_JANELA_PASSOS);

  if (passo === null) {
    await registrarAuditoria({
      acao: "TOTP_FALHA",
      userId: sessao.usuario.id,
      ip: origem.ip,
      userAgent: origem.userAgent,
    });

    return { estado: "invalido" };
  }

  if (await passoJaUsado(sessao.usuario.id, passo)) {
    await registrarAuditoria({
      acao: "TOTP_FALHA",
      userId: sessao.usuario.id,
      ip: origem.ip,
      userAgent: origem.userAgent,
      metadata: { motivo: "replay", passo },
    });

    return { estado: "reutilizado" };
  }

  // Grava ANTES de emitir a sessao: se a trilha falhar, o passo nao fica
  // registrado como consumido, entao a promocao nao acontece (fail closed).
  const gravou = await registrarAuditoria({
    acao: acaoSucesso,
    userId: sessao.usuario.id,
    ip: origem.ip,
    userAgent: origem.userAgent,
    metadata: { passo },
  });

  if (!gravou) return { estado: "invalido" };

  return { estado: "ok", sessao: await promoverSessao(sessao, origem) };
}

export type ResultadoAtivacaoTotp =
  | { estado: "ja_ativo" }
  | { estado: "invalido" }
  | { estado: "reutilizado" }
  | { estado: "ok"; sessao: SessaoEmitida; codigosRecuperacao: string[] };

/**
 * Ativa o 2FA: confere o primeiro codigo, liga a flag, emite os codigos de
 * recuperacao e promove a sessao. Os codigos aparecem uma unica vez.
 */
export async function ativarTotp(
  sessao: SessaoResolvida,
  codigo: string,
  origem: OrigemRequisicao,
): Promise<ResultadoAtivacaoTotp> {
  if (sessao.usuario.totpAtivo) return { estado: "ja_ativo" };

  const resultado = await consumirCodigoTotp(sessao, codigo, origem, "TOTP_ATIVADO");
  if (resultado.estado !== "ok") return resultado;

  const codigos = Array.from({ length: QTD_CODIGOS_RECUPERACAO }, () => gerarCodigoRecuperacao());
  const hashes = await Promise.all(
    codigos.map((codigoRecuperacao) => hashDeSenha(normalizarCodigoRecuperacao(codigoRecuperacao))),
  );

  const prisma = getPrisma();

  await prisma.$transaction(async (tx) => {
    await tx.user.update({
      where: { id: sessao.usuario.id },
      data: { totpAtivo: true },
    });

    // Ativacao repetida nao pode deixar codigo antigo valido.
    await tx.recoveryCode.deleteMany({ where: { userId: sessao.usuario.id } });

    await tx.recoveryCode.createMany({
      data: hashes.map((codigoHash) => ({ codigoHash, userId: sessao.usuario.id })),
    });
  });

  return { estado: "ok", sessao: resultado.sessao, codigosRecuperacao: codigos };
}

/** Segundo fator no login de quem ja tem 2FA ativo. */
export async function verificarTotp(
  sessao: SessaoResolvida,
  codigo: string,
  origem: OrigemRequisicao,
): Promise<ResultadoTotp> {
  if (!sessao.usuario.totpAtivo) return { estado: "invalido" };

  return consumirCodigoTotp(sessao, codigo, origem, "TOTP_OK");
}

/**
 * Codigo de recuperacao: substitui o TOTP quando o usuario perde o aparelho.
 *
 * Compara contra TODOS os codigos nao usados mesmo depois de achar o certo -
 * sair no primeiro acerto vazaria, por tempo de resposta, quantos codigos ainda
 * restam.
 */
export async function usarCodigoRecuperacao(
  sessao: SessaoResolvida,
  codigoInformado: string,
  origem: OrigemRequisicao,
): Promise<ResultadoTotp> {
  const prisma = getPrisma();
  const normalizado = normalizarCodigoRecuperacao(codigoInformado);

  const candidatos = await prisma.recoveryCode.findMany({
    where: { userId: sessao.usuario.id, usadoEm: null },
    select: { id: true, codigoHash: true },
  });

  let escolhido: string | null = null;

  for (const candidato of candidatos) {
    const confere = await conferirSenha(candidato.codigoHash, normalizado);
    if (confere && escolhido === null) escolhido = candidato.id;
  }

  if (escolhido === null) {
    await registrarAuditoria({
      acao: "TOTP_FALHA",
      userId: sessao.usuario.id,
      ip: origem.ip,
      userAgent: origem.userAgent,
      metadata: { motivo: "codigo_recuperacao_invalido" },
    });

    return { estado: "invalido" };
  }

  // updateMany com `usadoEm: null`: duas requisicoes simultaneas com o mesmo
  // codigo nao conseguem consumi-lo duas vezes.
  const consumo = await prisma.recoveryCode.updateMany({
    where: { id: escolhido, usadoEm: null },
    data: { usadoEm: new Date() },
  });

  if (consumo.count === 0) return { estado: "reutilizado" };

  await registrarAuditoria({
    acao: "CODIGO_RECUPERACAO_USADO",
    userId: sessao.usuario.id,
    ip: origem.ip,
    userAgent: origem.userAgent,
    metadata: { restantes: candidatos.length - 1 },
  });

  return { estado: "ok", sessao: await promoverSessao(sessao, origem) };
}

// ---------------------------------------------------------------------------
// Logout e senha
// ---------------------------------------------------------------------------

export async function logout(sessao: SessaoResolvida, origem: OrigemRequisicao): Promise<void> {
  await revogarSessao(sessao.id);

  await registrarAuditoria({
    acao: "LOGOUT",
    userId: sessao.usuario.id,
    ip: origem.ip,
    userAgent: origem.userAgent,
  });
}

/**
 * Inicia o reset de senha. Sempre retorna void: a rota responde igual havendo
 * conta ou nao, senao vira consulta de "este e-mail e cliente?".
 */
export async function solicitarResetDeSenha(
  email: string,
  origem: OrigemRequisicao,
): Promise<void> {
  const prisma = getPrisma();

  await registrarAuditoria({
    acao: "SENHA_RESET_SOLICITADO",
    alvo: email,
    ip: origem.ip,
    userAgent: origem.userAgent,
  });

  const usuario = await prisma.user.findUnique({
    where: { email },
    select: { id: true, nome: true, desativadoEm: true },
  });

  if (usuario === null || usuario.desativadoEm !== null) return;

  // Pedido novo invalida os anteriores: varios links validos ao mesmo tempo
  // multiplicam a chance de um deles vazar por caixa de e-mail comprometida.
  await prisma.token.updateMany({
    where: { userId: usuario.id, tipo: "RESET_SENHA", usadoEm: null },
    data: { usadoEm: new Date() },
  });

  const ttl = env().TOKEN_RESET_TTL_MINUTOS;
  const token = await criarTokenDeUsoUnico(usuario.id, "RESET_SENHA", ttl);

  await enviarEmail({
    para: email,
    assunto: "Redefinicao de senha do Conciliador",
    texto:
      `Ola, ${usuario.nome}.\n\nPara definir uma senha nova:\n` +
      `${montarLink("/auth/redefinir-senha", token)}\n\n` +
      `O link vale ${ttl} minutos e serve uma unica vez.\n` +
      "Se nao foi voce, ignore - a senha atual continua valendo.",
  });
}

/**
 * Conclui o reset. Troca o hash e derruba TODAS as sessoes: se a conta estava
 * comprometida, a sessao do atacante morre junto com a senha antiga.
 */
export async function redefinirSenha(
  token: string,
  novaSenha: string,
  origem: OrigemRequisicao,
): Promise<boolean> {
  const prisma = getPrisma();

  const registro = await prisma.token.findUnique({
    where: { tokenHash: hashDeToken(token) },
    select: { id: true, tipo: true, userId: true, expiraEm: true, usadoEm: true },
  });

  if (registro === null) return false;
  if (registro.tipo !== "RESET_SENHA") return false;
  if (registro.usadoEm !== null) return false;
  if (registro.expiraEm.getTime() <= Date.now()) return false;

  const senhaHash = await hashDeSenha(novaSenha);

  const trocou = await prisma.$transaction(async (tx) => {
    const marcado = await tx.token.updateMany({
      where: { id: registro.id, usadoEm: null },
      data: { usadoEm: new Date() },
    });

    if (marcado.count === 0) return false;

    await tx.user.update({
      where: { id: registro.userId },
      data: { senhaHash },
    });

    return true;
  });

  if (!trocou) return false;

  await revogarSessoesDoUsuario(registro.userId);

  await registrarAuditoria({
    acao: "SENHA_ALTERADA",
    userId: registro.userId,
    ip: origem.ip,
    userAgent: origem.userAgent,
    metadata: { via: "reset" },
  });

  return true;
}
