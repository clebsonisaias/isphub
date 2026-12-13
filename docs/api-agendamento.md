# API de agendamento (sistemas parceiros)

Permite que um sistema do provedor (ERP, CRM, bot) consulte as vagas da agenda de
visitas da ISPhub e marque a visita de uma OS. O AtendAI usa esta mesma API.

Base: `https://api.isphub.net.br/api/parceiro/v1/agenda`
Especificação completa: `docs/openapi.yaml`, tag **API de agendamento**.

## Autenticação

```
Authorization: Bearer isk_...
```

A chave é gerada no painel, em **Provedores → (provedor) → API de agendamento**.
Aparece uma única vez; o servidor guarda só o hash. Regerar invalida a anterior
na hora. Cada chave pertence a um provedor e só enxerga as OS dele: `provedorId`
no corpo é ignorado. Limite de 120 requisições por minuto por IP.

## Regras que o servidor aplica

Quem chama não precisa reimplementar nada disso, só tratar o 409:

| Regra | Como aparece |
|---|---|
| 15 visitas por turno (manhã 8h–12h, tarde 13h–17h), 30 por dia | janela some de `GET /vagas`; `POST /marcar` responde 409 "Turno lotado" |
| Sábado só de manhã | tarde de sábado nunca é oferecida; 409 "Sabado so tem atendimento de manha" |
| Domingo e feriados nacionais | não oferecidos; 409 "Nao ha atendimento neste dia" |
| Feriados municipais e mutirões | cadastrados pelo supervisor em Agenda → Exceções |
| Antecedência mínima (2h) | a manhã de hoje some depois das 6h |
| Teto por região | com `regiao` informada, um bairro cheio recusa mesmo com vaga no turno |

## Endpoints

| Método | Caminho | Uso |
|---|---|---|
| GET | `/vagas?regiao=&quantas=6` | próximas janelas que cabem |
| POST | `/marcar` | marca ou remarca a visita de uma OS |
| GET | `/os/{sgpOsId}` | andamento da OS: status, primeiro nome do técnico, dia/turno, ordem na rota (sem ETA) |
| GET | `/marcacao/{sgpOsId}` | o que está marcado para a OS (ou `null`) |
| DELETE | `/marcacao/{sgpOsId}` | desmarca |
| POST | `/marcacao/{sgpOsId}/confirmar` | cliente confirmou |
| POST | `/marcacao/{sgpOsId}/remarcar` | cliente remarcou sozinho (conta no teto de 2) |
| GET | `/visitas?dia=AAAA-MM-DD` | visitas do dia, para lembrete |
| GET | `/feriados?dias=14` | feriados e dias sem atendimento dos próximos dias |
| POST | `/os/aberta` | avisa que a OS acabou de ser aberta (só histórico) |
| GET | `/cliente?telefone=` (ou `documento=`, `contrato=`) | as OS de um cliente, com andamento e marcação |
| POST | `/os/{sgpOsId}/avaliacao` | nota de 1 a 5 do cliente, só de OS concluída |

## Buscar pelo cliente

O cliente quase nunca sabe o número da OS. Com o telefone da conversa:

```bash
curl -H "Authorization: Bearer isk_..." \
  "https://api.isphub.net.br/api/parceiro/v1/agenda/cliente?telefone=5584999991234"
```

Mande um critério só. O telefone confere pelos últimos 8 dígitos, então tanto
faz vir com 55, DDD, 9 da frente ou máscara. Voltam as OS abertas e as encerradas
abertas nos últimos 30 dias (no máximo 10), cada uma com o andamento (igual a
`GET /os/{id}`) e a marcação (igual a `GET /marcacao/{id}`). Do cliente e do
técnico sai só o primeiro nome.

## O que o cliente ainda pode remarcar

`GET /marcacao/{id}` traz `remarcacao`:

```json
"remarcacao": { "pode": true, "restantes": 1, "ate": "2026-12-14", "motivo": null }
```

`ate` é a véspera da visita. Com `pode: false` (`motivo` `max_remarcacoes` ou
`tarde_demais`), não ofereça outra data pelo autoatendimento: passe para um
humano, que remarca por `POST /marcar` sem gastar o limite do cliente.

## Avaliação

```bash
curl -X POST -H "Authorization: Bearer isk_..." -H "Content-Type: application/json" \
  -d '{"nota":5,"comentario":"Técnico pontual"}' \
  https://api.isphub.net.br/api/parceiro/v1/agenda/os/12345/avaliacao
```

Só de OS concluída (409 antes disso). Mandar de novo sobrescreve. `GET /os/{id}`
traz `avaliada`, para não pedir a nota duas vezes.

## Avisos de andamento (ISPhub → AtendAI)

Ligados por provedor em **Provedores → (provedor) → AtendAI → Avisos de andamento
ao AtendAI**. Em até 1 minuto depois do fato, o ISPhub chama no AtendAI:

```
POST {baseUrl}/api/externo/v1/isphub/evento
Authorization: Bearer ak_...   (a mesma chave já cadastrada)
```

```json
{
  "id": "uuid do aviso (use para não processar duas vezes)",
  "evento": "tecnico_a_caminho",
  "sgpOsId": "12345",
  "ocorridoEm": "2026-12-13T14:02:00.000Z",
  "telefone": "5584999991234",
  "tecnicoPrimeiroNome": "Carlos"
}
```

| `evento` | Quando | Campos extras |
|---|---|---|
| `tecnico_a_caminho` | OS foi para "em deslocamento" | `telefone`, `tecnicoPrimeiroNome` |
| `atendimento_iniciado` | OS foi para "em execução" | idem |
| `os_concluida` | OS concluída | idem |
| `os_cancelada` | OS cancelada | idem |
| `visita_marcada` / `visita_remarcada` / `visita_desmarcada` | mudança na agenda feita **fora** do AtendAI (painel, SGP, planilha, link do cliente) | `dia`, `turno`, `diaAnterior`, `turnoAnterior`, `origem`, `protocolo`, `telefone` |

O aviso é contexto para a conversa, não um pedido para mandar mensagem: o
"técnico a caminho" já sai para o cliente pelo próprio ISPhub. Responda 2xx.
Se o AtendAI responder 404 (rota ainda não existe), 401/403, 429 ou 5xx, o
ISPhub para e tenta de novo no minuto seguinte, sem gastar tentativa. Outro 4xx
conta como recusa daquele aviso (até 5 tentativas). Aviso com mais de 6 horas é
descartado.

## Exemplo

```bash
curl -H "Authorization: Bearer isk_..." \
  "https://api.isphub.net.br/api/parceiro/v1/agenda/vagas?regiao=Macaíba&quantas=4"
```

```json
{ "vagas": [
  { "dia": "2026-10-09", "turno": "tarde", "livres": 7, "inicioEm": "2026-10-09T16:00:00.000Z" },
  { "dia": "2026-10-10", "turno": "manha", "livres": 15, "inicioEm": "2026-10-10T11:00:00.000Z" },
  { "dia": "2026-10-13", "turno": "manha", "livres": 15, "inicioEm": "2026-10-13T11:00:00.000Z" },
  { "dia": "2026-10-13", "turno": "tarde", "livres": 15, "inicioEm": "2026-10-13T16:00:00.000Z" }
] }
```

Repare: 10/10 é sábado e só a manhã aparece; 11/10 é domingo e 12/10 é feriado
nacional, então nenhum dos dois entra.

```bash
curl -X POST -H "Authorization: Bearer isk_..." -H "Content-Type: application/json" \
  -d '{"sgpOsId":"12345","dia":"2026-10-10","turno":"manha","regiao":"Macaíba","marcadoPor":"Maria"}' \
  https://api.isphub.net.br/api/parceiro/v1/agenda/marcar
```

`201` → `{ "id": "...", "dia": "2026-10-10", "turno": "manha", "inicioEm": "..." }`
`409` → `{ "error": "Turno lotado — escolha outro dia ou turno." }` (ofereça outra vaga)

A OS não precisa existir ainda no espelho da ISPhub: marque no mesmo instante em
que a abrir no SGP. A data é gravada no SGP pela ISPhub logo após a resposta.
