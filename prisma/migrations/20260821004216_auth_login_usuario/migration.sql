-- AlterEnum
-- This migration adds more than one value to an enum.
-- With PostgreSQL versions 11 and earlier, this is not possible
-- in a single migration. This can be worked around by creating
-- multiple migrations, each migration adding only one value to
-- the enum.


ALTER TYPE "AcaoAudit" ADD VALUE 'LOGIN_BLOQUEADO';
ALTER TYPE "AcaoAudit" ADD VALUE 'LOGIN_EMAIL_NAO_VERIFICADO';

-- AlterTable
ALTER TABLE "usuario" ADD COLUMN     "usuario" VARCHAR(32) NOT NULL;

-- CreateIndex
CREATE UNIQUE INDEX "usuario_usuario_key" ON "usuario"("usuario");

