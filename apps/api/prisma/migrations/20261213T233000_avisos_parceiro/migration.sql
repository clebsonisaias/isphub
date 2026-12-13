ALTER TABLE "atendai_configs"
  ADD COLUMN IF NOT EXISTS "avisosEventosAtivo" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS "avisos_parceiro" (
  "id" TEXT NOT NULL,
  "provedorId" TEXT NOT NULL,
  "sgpOsId" TEXT NOT NULL,
  "chave" TEXT NOT NULL,
  "evento" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "ocorridoEm" TIMESTAMP(3) NOT NULL,
  "tentativas" INTEGER NOT NULL DEFAULT 0,
  "enviadoEm" TIMESTAMP(3),
  "ultimoErro" TEXT,
  "criadoEm" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "avisos_parceiro_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "avisos_parceiro_provedorId_fkey" FOREIGN KEY ("provedorId") REFERENCES "provedores"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS "avisos_parceiro_chave_key" ON "avisos_parceiro"("chave");
CREATE INDEX IF NOT EXISTS "avisos_parceiro_enviadoEm_criadoEm_idx" ON "avisos_parceiro"("enviadoEm", "criadoEm");
CREATE INDEX IF NOT EXISTS "avisos_parceiro_provedorId_sgpOsId_idx" ON "avisos_parceiro"("provedorId", "sgpOsId");
