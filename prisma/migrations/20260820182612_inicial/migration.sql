-- CreateEnum
CREATE TYPE "TipoToken" AS ENUM ('VERIFICACAO_EMAIL', 'RESET_SENHA');

-- CreateEnum
CREATE TYPE "StatusConciliacao" AS ENUM ('RASCUNHO', 'PROCESSANDO', 'CONCLUIDA', 'FALHA');

-- CreateEnum
CREATE TYPE "OrigemLancamento" AS ENUM ('BANCO', 'CONTROLE');

-- CreateEnum
CREATE TYPE "TipoMatch" AS ENUM ('EXATO', 'TOLERANCIA', 'FUZZY', 'PARCELADO');

-- CreateEnum
CREATE TYPE "PapelMatch" AS ENUM ('BANCO', 'CONTROLE');

-- CreateEnum
CREATE TYPE "AcaoAudit" AS ENUM ('REGISTRO', 'LOGIN_OK', 'LOGIN_FALHA', 'TOTP_OK', 'TOTP_FALHA', 'LOGOUT', 'SENHA_ALTERADA', 'SENHA_RESET_SOLICITADO', 'EMAIL_VERIFICADO', 'TOTP_ATIVADO', 'TOTP_DESATIVADO', 'CODIGO_RECUPERACAO_USADO', 'UPLOAD_ARQUIVO', 'CONCILIACAO_CRIADA', 'CONCILIACAO_PROCESSADA', 'EXPORT_GERADO', 'CONTA_DESATIVADA', 'ALERTA_SEGURANCA');

-- CreateTable
CREATE TABLE "usuario" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "nome" VARCHAR(120) NOT NULL,
    "senhaHash" TEXT NOT NULL,
    "emailVerificado" BOOLEAN NOT NULL DEFAULT false,
    "totpSecretCifrado" BYTEA,
    "totpAtivo" BOOLEAN NOT NULL DEFAULT false,
    "criadoEm" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizadoEm" TIMESTAMPTZ(6) NOT NULL,
    "desativadoEm" TIMESTAMPTZ(6),

    CONSTRAINT "usuario_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "sessao" (
    "id" UUID NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "userId" UUID NOT NULL,
    "totpValidado" BOOLEAN NOT NULL DEFAULT false,
    "criadoEm" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiraEm" TIMESTAMPTZ(6) NOT NULL,
    "ultimoUsoEm" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revogadaEm" TIMESTAMPTZ(6),
    "rotacionadaDeId" UUID,
    "ip" INET,
    "userAgent" VARCHAR(255),

    CONSTRAINT "sessao_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "token" (
    "id" UUID NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "tipo" "TipoToken" NOT NULL,
    "userId" UUID NOT NULL,
    "criadoEm" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiraEm" TIMESTAMPTZ(6) NOT NULL,
    "usadoEm" TIMESTAMPTZ(6),

    CONSTRAINT "token_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "codigo_recuperacao" (
    "id" UUID NOT NULL,
    "codigoHash" TEXT NOT NULL,
    "userId" UUID NOT NULL,
    "criadoEm" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "usadoEm" TIMESTAMPTZ(6),

    CONSTRAINT "codigo_recuperacao_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "conciliacao" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "nome" VARCHAR(160) NOT NULL,
    "status" "StatusConciliacao" NOT NULL DEFAULT 'RASCUNHO',
    "toleranciaDias" INTEGER NOT NULL DEFAULT 3,
    "toleranciaValor" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "scoreMinimoFuzzy" DOUBLE PRECISION NOT NULL DEFAULT 0.82,
    "criadoEm" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "atualizadoEm" TIMESTAMPTZ(6) NOT NULL,
    "processadoEm" TIMESTAMPTZ(6),
    "erroMensagem" TEXT,

    CONSTRAINT "conciliacao_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "lancamento" (
    "id" UUID NOT NULL,
    "conciliacaoId" UUID NOT NULL,
    "origem" "OrigemLancamento" NOT NULL,
    "data" DATE NOT NULL,
    "valor" DECIMAL(14,2) NOT NULL,
    "descricao" VARCHAR(500) NOT NULL,
    "descricaoNormalizada" VARCHAR(500) NOT NULL,
    "hashDedup" CHAR(64) NOT NULL,
    "linhaOrigem" INTEGER,
    "idExterno" VARCHAR(120),
    "criadoEm" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "lancamento_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "match" (
    "id" UUID NOT NULL,
    "conciliacaoId" UUID NOT NULL,
    "tipo" "TipoMatch" NOT NULL,
    "score" DOUBLE PRECISION NOT NULL,
    "difDias" INTEGER NOT NULL DEFAULT 0,
    "difValor" DECIMAL(14,2) NOT NULL DEFAULT 0,
    "criadoEm" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "match_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "match_item" (
    "matchId" UUID NOT NULL,
    "lancamentoId" UUID NOT NULL,
    "papel" "PapelMatch" NOT NULL,

    CONSTRAINT "match_item_pkey" PRIMARY KEY ("matchId","lancamentoId")
);

-- CreateTable
CREATE TABLE "audit_log" (
    "id" BIGSERIAL NOT NULL,
    "userId" UUID,
    "acao" "AcaoAudit" NOT NULL,
    "alvo" VARCHAR(255),
    "ip" INET,
    "userAgent" VARCHAR(255),
    "metadata" JSONB,
    "quando" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_log_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "usuario_email_key" ON "usuario"("email");

-- CreateIndex
CREATE INDEX "usuario_criadoEm_idx" ON "usuario"("criadoEm");

-- CreateIndex
CREATE UNIQUE INDEX "sessao_tokenHash_key" ON "sessao"("tokenHash");

-- CreateIndex
CREATE INDEX "sessao_userId_idx" ON "sessao"("userId");

-- CreateIndex
CREATE INDEX "sessao_expiraEm_idx" ON "sessao"("expiraEm");

-- CreateIndex
CREATE UNIQUE INDEX "token_tokenHash_key" ON "token"("tokenHash");

-- CreateIndex
CREATE INDEX "token_userId_tipo_idx" ON "token"("userId", "tipo");

-- CreateIndex
CREATE INDEX "token_expiraEm_idx" ON "token"("expiraEm");

-- CreateIndex
CREATE INDEX "codigo_recuperacao_userId_idx" ON "codigo_recuperacao"("userId");

-- CreateIndex
CREATE INDEX "conciliacao_userId_criadoEm_idx" ON "conciliacao"("userId", "criadoEm");

-- CreateIndex
CREATE INDEX "lancamento_conciliacaoId_origem_idx" ON "lancamento"("conciliacaoId", "origem");

-- CreateIndex
CREATE INDEX "lancamento_conciliacaoId_data_idx" ON "lancamento"("conciliacaoId", "data");

-- CreateIndex
CREATE INDEX "lancamento_conciliacaoId_hashDedup_idx" ON "lancamento"("conciliacaoId", "hashDedup");

-- CreateIndex
CREATE INDEX "match_conciliacaoId_tipo_idx" ON "match"("conciliacaoId", "tipo");

-- CreateIndex
CREATE INDEX "match_item_lancamentoId_idx" ON "match_item"("lancamentoId");

-- CreateIndex
CREATE INDEX "audit_log_userId_quando_idx" ON "audit_log"("userId", "quando");

-- CreateIndex
CREATE INDEX "audit_log_acao_quando_idx" ON "audit_log"("acao", "quando");

-- CreateIndex
CREATE INDEX "audit_log_alvo_quando_idx" ON "audit_log"("alvo", "quando");

-- AddForeignKey
ALTER TABLE "sessao" ADD CONSTRAINT "sessao_userId_fkey" FOREIGN KEY ("userId") REFERENCES "usuario"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "token" ADD CONSTRAINT "token_userId_fkey" FOREIGN KEY ("userId") REFERENCES "usuario"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "codigo_recuperacao" ADD CONSTRAINT "codigo_recuperacao_userId_fkey" FOREIGN KEY ("userId") REFERENCES "usuario"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "conciliacao" ADD CONSTRAINT "conciliacao_userId_fkey" FOREIGN KEY ("userId") REFERENCES "usuario"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "lancamento" ADD CONSTRAINT "lancamento_conciliacaoId_fkey" FOREIGN KEY ("conciliacaoId") REFERENCES "conciliacao"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match" ADD CONSTRAINT "match_conciliacaoId_fkey" FOREIGN KEY ("conciliacaoId") REFERENCES "conciliacao"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_item" ADD CONSTRAINT "match_item_matchId_fkey" FOREIGN KEY ("matchId") REFERENCES "match"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "match_item" ADD CONSTRAINT "match_item_lancamentoId_fkey" FOREIGN KEY ("lancamentoId") REFERENCES "lancamento"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_userId_fkey" FOREIGN KEY ("userId") REFERENCES "usuario"("id") ON DELETE SET NULL ON UPDATE CASCADE;
