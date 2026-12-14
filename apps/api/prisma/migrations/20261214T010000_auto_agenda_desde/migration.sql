-- O agendador automatico so marca OS cadastradas a partir deste instante.
-- Nulo = todas (comportamento de antes). Decisao de 14/12/2026.
ALTER TABLE "agenda_config" ADD COLUMN "autoAgendaDesde" TIMESTAMP(3);
