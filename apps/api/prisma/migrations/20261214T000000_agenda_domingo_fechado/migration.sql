-- Domingo deixa de ter visita tecnica; segunda a sabado o dia todo, 15 de
-- manha + 15 de tarde, teto do dia de 30. Decisao do usuario em 13/12/2026,
-- desfaz a de 23/10/2026 (20261023T120000_agenda_domingo).
-- O gestor ainda pode reabrir um domingo pontual pela excecao "atende" do dia.
ALTER TABLE "agenda_config" ALTER COLUMN "diasAtendidos" SET DEFAULT ARRAY[1, 2, 3, 4, 5, 6]::INTEGER[];
UPDATE "agenda_config" SET
  "diasAtendidos" = ARRAY[1, 2, 3, 4, 5, 6]::INTEGER[],
  "vagasManha" = 15,
  "vagasTarde" = 15,
  "vagasDia" = 30;
