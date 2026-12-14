-- Visita tecnica de segunda a sabado, o dia todo; domingo nunca.
-- Decisao do usuario em 13/12/2026 (substitui o plantao de domingo de 23/10/2026).
-- O codigo ja fecha o domingo sozinho; isto so deixa a config coerente com ele.
UPDATE "agenda_config" SET "diasAtendidos" = array_remove("diasAtendidos", 0);
ALTER TABLE "agenda_config" ALTER COLUMN "diasAtendidos" SET DEFAULT ARRAY[1, 2, 3, 4, 5, 6]::INTEGER[];
ALTER TABLE "agenda_config" DROP COLUMN "vagasDomingo";
