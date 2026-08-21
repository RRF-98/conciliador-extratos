/**
 * Configuracao da aplicacao.
 *
 * Regra: nenhum modulo le `process.env` diretamente. Todo acesso passa por aqui,
 * validado por schema. Assim uma variavel ausente derruba o boot em vez de virar
 * `undefined` que so explode em producao, tres semanas depois, no caminho de erro.
 *
 * Fail closed: se a validacao falhar, o processo encerra. Nunca assume default
 * inseguro para segredo.
 */
import { z } from "zod";

import { carregarArquivoEnv } from "./dotenv.js";

/** Tamanho exigido da chave AES-256, em bytes. */
const TAMANHO_CHAVE_AES_256 = 32;
/** Entropia minima aceita para segredo de cookie/sessao, em bytes. */
const TAMANHO_MINIMO_SEGREDO = 32;

/**
 * Valida material criptografico informado em base64.
 * Rejeita chave curta: AES-256-GCM com chave de 8 bytes "funciona" na API do Node
 * derivando silenciosamente, e o resultado e cifra fraca sem nenhum aviso.
 */
function chaveBase64(bytesMinimos: number, bytesExatos?: number) {
  return z.string().superRefine((valor, ctx) => {
    let buf: Buffer;
    try {
      buf = Buffer.from(valor, "base64");
    } catch {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "nao e base64 valido" });
      return;
    }

    // Buffer.from com base64 nao lanca em entrada invalida: ele ignora os
    // caracteres fora do alfabeto. Por isso o tamanho e a unica checagem confiavel.
    if (bytesExatos !== undefined && buf.length !== bytesExatos) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `precisa decodificar para exatamente ${bytesExatos} bytes (veio ${buf.length})`,
      });
      return;
    }

    if (buf.length < bytesMinimos) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `precisa de no minimo ${bytesMinimos} bytes (veio ${buf.length})`,
      });
    }
  });
}

const schemaEnv = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    PORT: z.coerce.number().int().min(1).max(65_535).default(3000),
    /** URL publica da app. Usada para montar link de verificacao de e-mail. */
    APP_URL: z.string().url().default("http://localhost:3000"),

    /** Conexao de runtime: role sem DDL. */
    DATABASE_URL: z.string().url(),
    /** Conexao de migration: role com DDL. So usada por `prisma migrate`. */
    MIGRATION_DATABASE_URL: z.string().url(),

    /** Chave AES-256-GCM para cifrar coluna sensivel (segredo TOTP). 32 bytes. */
    ENCRYPTION_KEY: chaveBase64(TAMANHO_CHAVE_AES_256, TAMANHO_CHAVE_AES_256),
    /** Segredo de assinatura do cookie de sessao. */
    COOKIE_SECRET: chaveBase64(TAMANHO_MINIMO_SEGREDO),

    /** Validade da sessao completa (pos-2FA), em minutos. */
    SESSION_TTL_MINUTOS: z.coerce.number().int().positive().default(720),
    /** Validade da sessao parcial (pre-2FA). Curta de proposito. */
    SESSION_PARCIAL_TTL_MINUTOS: z.coerce.number().int().positive().default(10),
    /** Validade do link de verificacao de e-mail, em minutos. */
    TOKEN_EMAIL_TTL_MINUTOS: z.coerce.number().int().positive().default(1_440),
    /** Validade do link de reset de senha, em minutos. */
    TOKEN_RESET_TTL_MINUTOS: z.coerce.number().int().positive().default(30),

    /** Gatilho de alerta: falhas de login por conta na janela. */
    ALERTA_FALHAS_POR_CONTA: z.coerce.number().int().positive().default(5),
    /** Gatilho de alerta: falhas de login por IP na janela. */
    ALERTA_FALHAS_POR_IP: z.coerce.number().int().positive().default(20),
    /** Janela de observacao dos gatilhos, em minutos. */
    ALERTA_JANELA_MINUTOS: z.coerce.number().int().positive().default(15),
    /** Destino do alerta de seguranca. Ausente = alerta so vai para o log. */
    ALERTA_WEBHOOK_URL: z.string().url().optional(),

    /** Teto de tamanho de arquivo de upload, em bytes. Default 10 MiB. */
    UPLOAD_MAX_BYTES: z.coerce.number().int().positive().default(10 * 1024 * 1024),
    /** Teto de linhas por arquivo. Trava zip bomb / CSV gigante. */
    UPLOAD_MAX_LINHAS: z.coerce.number().int().positive().default(50_000),

    /** Nome que aparece no app autenticador (Google Authenticator, Aegis...). */
    TOTP_EMISSOR: z.string().min(1).max(64).default("Conciliador"),
    /**
     * Tolerancia de relogio do TOTP, em passos de 30s. 1 = aceita o passo
     * anterior e o seguinte. Aumentar alarga a janela de replay de um codigo
     * interceptado - por isso o default e o minimo utilizavel.
     */
    TOTP_JANELA_PASSOS: z.coerce.number().int().min(0).max(4).default(1),

    /**
     * Bloqueio temporario da conta apos falhas consecutivas de login.
     * Diferente do gatilho de ALERTA: alerta avisa, bloqueio nega.
     */
    BLOQUEIO_FALHAS_POR_CONTA: z.coerce.number().int().positive().default(10),
    /** Duracao do bloqueio e janela de contagem, em minutos. */
    BLOQUEIO_JANELA_MINUTOS: z.coerce.number().int().positive().default(15),

    /** Rate limit global por IP: requisicoes por janela. */
    RATE_LIMIT_GLOBAL_MAX: z.coerce.number().int().positive().default(300),
    /** Rate limit das rotas de autenticacao (login, reset, TOTP). */
    RATE_LIMIT_AUTH_MAX: z.coerce.number().int().positive().default(10),
    /** Janela dos dois limites acima, em minutos. */
    RATE_LIMIT_JANELA_MINUTOS: z.coerce.number().int().positive().default(15),

    /**
     * Confiar em X-Forwarded-For. So ligar quando houver proxy reverso proprio
     * na frente: ligado sem proxy, qualquer cliente forja o proprio IP e escapa
     * do rate limit e do alerta por IP.
     */
    TRUST_PROXY: z
      .enum(["true", "false"])
      .default("false")
      .transform((valor) => valor === "true"),

    /**
     * Entrega de e-mail. `log` imprime o link no console (dev), `arquivo` grava
     * um .eml em MAIL_DIR. Nao ha driver SMTP nesta etapa - ver README.
     */
    MAIL_DRIVER: z.enum(["log", "arquivo"]).default("log"),
    /** Destino do driver `arquivo`. */
    MAIL_DIR: z.string().min(1).default("./tmp/emails"),
    /** Remetente exibido nas mensagens. */
    MAIL_REMETENTE: z.string().min(3).default("nao-responda@conciliador.local"),

    /**
     * Retencao da trilha de auditoria, em dias. A trilha guarda e-mail no campo
     * `alvo`: log de seguranca com dado pessoal e sem prazo vira coleta
     * indefinida, que a LGPD nao admite. Um ano cobre investigacao de incidente.
     */
    RETENCAO_AUDITORIA_DIAS: z.coerce.number().int().positive().default(365),
    /** Carencia para apagar sessao morta e token ja consumido, em dias. */
    RETENCAO_SESSAO_DIAS: z.coerce.number().int().positive().default(7),

    /**
     * Origens extras aceitas em requisicao que muda estado (checagem de CSRF),
     * separadas por virgula. APP_URL ja entra sozinha; isto cobre o caso de a
     * aplicacao responder por mais de um nome (ex: dominio novo em transicao).
     * Cada item precisa ser URL absoluta - so o `origin` dela e usado.
     */
    ORIGENS_EXTRA: z
      .string()
      .default("")
      .transform((valor) =>
        valor
          .split(",")
          .map((item) => item.trim())
          .filter((item) => item !== ""),
      )
      .pipe(z.array(z.string().url())),
  })
  .superRefine((env, ctx) => {
    // Em producao o cookie so viaja em HTTPS. Se APP_URL for http, o cookie
    // Secure nunca chega de volta e o login quebra de forma silenciosa - ou pior,
    // alguem remove o Secure para "resolver" e a sessao passa a trafegar em claro.
    if (env.NODE_ENV === "production" && !env.APP_URL.startsWith("https://")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["APP_URL"],
        message: "em producao APP_URL precisa ser https",
      });
    }

    // Fail closed: nenhum dos drivers desta etapa entrega e-mail de verdade.
    // Em producao isso significa que ninguem confirmaria e-mail nem
    // recuperaria senha - falha silenciosa e pior que boot recusado.
    if (env.NODE_ENV === "production") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["MAIL_DRIVER"],
        message:
          "nao ha driver SMTP implementado (Etapa 2). Producao exige entrega real de e-mail.",
      });
    }

    // Bloqueio precisa disparar depois do alerta, nunca antes: bloquear sem ter
    // alertado esconde o ataque justamente quando ele foi bem-sucedido o bastante
    // para travar a conta.
    if (env.BLOQUEIO_FALHAS_POR_CONTA < env.ALERTA_FALHAS_POR_CONTA) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["BLOQUEIO_FALHAS_POR_CONTA"],
        message: "precisa ser >= ALERTA_FALHAS_POR_CONTA",
      });
    }
  });

export type Env = z.infer<typeof schemaEnv>;

/**
 * Le e valida o ambiente. Em caso de erro, imprime SOMENTE o nome da variavel e
 * o motivo - nunca o valor, para nao vazar segredo em log de crash ou em CI.
 */
export function carregarEnv(fonte: NodeJS.ProcessEnv = process.env): Env {
  // Carrega o .env aqui, e nao no ponto de entrada, para que a validacao nao
  // dependa da ordem de avaliacao dos imports ESM - que roda antes de qualquer
  // linha de main(). E idempotente.
  if (fonte === process.env) carregarArquivoEnv();

  const resultado = schemaEnv.safeParse(fonte);

  if (!resultado.success) {
    const problemas = resultado.error.issues
      .map((issue) => `  - ${issue.path.join(".") || "(raiz)"}: ${issue.message}`)
      .join("\n");

    throw new Error(`Configuracao invalida:\n${problemas}`);
  }

  return resultado.data;
}

let cache: Env | undefined;

/** Env validado, carregado uma unica vez por processo. */
export function env(): Env {
  cache ??= carregarEnv();
  return cache;
}

/** Chave de cifragem ja decodificada. Nao guardar em variavel de longa vida. */
export function chaveDeCifragem(): Buffer {
  return Buffer.from(env().ENCRYPTION_KEY, "base64");
}

export const ehProducao = (): boolean => env().NODE_ENV === "production";
