ALTER TABLE "excecoes_agenda"
  ADD COLUMN IF NOT EXISTS "abrangencia" TEXT NOT NULL DEFAULT 'estadual',
  ADD COLUMN IF NOT EXISTS "municipio" TEXT NOT NULL DEFAULT '';

DROP INDEX IF EXISTS "excecoes_agenda_dia_key";

CREATE UNIQUE INDEX IF NOT EXISTS "excecoes_agenda_dia_municipio_key"
  ON "excecoes_agenda" ("dia", "municipio");
