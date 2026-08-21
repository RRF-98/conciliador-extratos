/**
 * Schemas de entrada das rotas de autenticacao.
 *
 * Todo boundary externo passa por aqui antes de encostar em regra de negocio ou
 * em query. O erro devolvido ao cliente e generico (ver http/servidor.ts); o
 * detalhe do schema fica no servidor.
 */
import { z } from "zod";

/** Politica de senha do projeto: 12+ caracteres, com letra e caractere especial. */
const MIN_SENHA = 12;
/**
 * Teto de 128. Nao e frescura: argon2 processa a senha inteira, entao senha de
 * 1 MB vira consumo de CPU controlado pelo cliente - negacao de servico barata.
 */
const MAX_SENHA = 128;

const TEM_LETRA = /\p{L}/u;
const TEM_ESPECIAL = /[^\p{L}\p{N}]/u;

/**
 * Normaliza em NFKC. Sem isso, a mesma senha digitada em teclado diferente
 * (acento composto vs. precomposto) gera bytes diferentes e o hash nao confere.
 * Precisa valer no cadastro E no login - por isso mora no schema compartilhado.
 */
const senhaBase = z
  .string()
  .min(MIN_SENHA, `precisa de no minimo ${MIN_SENHA} caracteres`)
  .max(MAX_SENHA, `precisa de no maximo ${MAX_SENHA} caracteres`)
  .transform((valor) => valor.normalize("NFKC"));

const senhaForte = senhaBase.superRefine((valor, ctx) => {
  if (!TEM_LETRA.test(valor)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "precisa conter letra" });
  }

  if (!TEM_ESPECIAL.test(valor)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "precisa conter caractere especial",
    });
  }
});

/** RFC 5321 limita o endereco a 254 caracteres. */
const email = z.string().trim().toLowerCase().email().max(254);

const usuario = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(32)
  .regex(/^[a-z0-9._-]+$/, "use apenas letras, numeros, ponto, hifen e underline");

const nome = z.string().trim().min(2).max(120);

/** Codigo TOTP: 6 digitos. Espaco e hifen sao tolerados na digitacao. */
const codigoTotp = z
  .string()
  .trim()
  .transform((valor) => valor.replace(/[\s-]/g, ""))
  .refine((valor) => /^\d{6}$/.test(valor), "codigo TOTP precisa ter 6 digitos");

/** Codigo de recuperacao em base32, com ou sem os hifens de exibicao. */
const codigoRecuperacao = z.string().trim().min(8).max(64);

/** Token opaco de e-mail/reset (base64url de 32 bytes). */
const tokenOpaco = z
  .string()
  .trim()
  .min(20)
  .max(200)
  .regex(/^[A-Za-z0-9_-]+$/, "token malformado");

export const schemaRegistro = z
  .object({
    nome,
    usuario,
    email,
    senha: senhaForte,
    confirmacaoSenha: z.string(),
  })
  .superRefine((dados, ctx) => {
    // A confirmacao tambem e checada no servidor: validacao so no front e UX,
    // nao controle.
    if (dados.senha !== dados.confirmacaoSenha.normalize("NFKC")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["confirmacaoSenha"],
        message: "as senhas nao conferem",
      });
    }

    // Senha igual ao proprio identificador e a primeira coisa que um ataque de
    // dicionario tenta.
    const minuscula = dados.senha.toLowerCase();
    if (minuscula === dados.email || minuscula === dados.usuario) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["senha"],
        message: "a senha nao pode ser igual ao e-mail ou ao usuario",
      });
    }
  });

export const schemaLogin = z.object({
  /** Aceita e-mail ou nome de usuario - a resolucao acontece no servico. */
  identificador: z.string().trim().toLowerCase().min(3).max(254),
  senha: senhaBase,
});

export const schemaCodigoTotp = z.object({ codigo: codigoTotp });

export const schemaCodigoRecuperacao = z.object({ codigo: codigoRecuperacao });

export const schemaEsqueciSenha = z.object({ email });

export const schemaRedefinirSenha = z
  .object({
    token: tokenOpaco,
    senha: senhaForte,
    confirmacaoSenha: z.string(),
  })
  .superRefine((dados, ctx) => {
    if (dados.senha !== dados.confirmacaoSenha.normalize("NFKC")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["confirmacaoSenha"],
        message: "as senhas nao conferem",
      });
    }
  });

export const schemaTokenQuery = z.object({ token: tokenOpaco });

export type DadosRegistro = z.infer<typeof schemaRegistro>;
export type DadosLogin = z.infer<typeof schemaLogin>;
export type DadosRedefinirSenha = z.infer<typeof schemaRedefinirSenha>;
