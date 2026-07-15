# Lyra

Engine **interna** da RedLaunch para rodar agentes conversacionais a partir de
**blocos de código versionados + uma definição declarativa** por bot. Não é
vendida nem exposta a clientes — é a bancada da agência (ver
`docs/LYRA-PLANO.md` no repo da Gestão).

**Primeiro case (esta Fase 0/1):** o secretário do sistema de gestão
(Jarvis/Prota) — o turno de voz completo (STT → LLM+tools → TTS), portado da
Edge `agente-turno` para um serviço Node que roda local e depois na VPS.

## Como funciona

Um **turno** é uma requisição HTTP stateless autenticada por JWT do Supabase —
o mesmo contrato da Edge atual, para migrar o app trocando só a URL:

```
POST /turno            → usa o bot padrão (secretario-gestao)
POST /turno/:botId     → escolhe o bot
GET  /saude            → status da engine, Redis e chaves de IA presentes
GET  /definicao/:botId → a definição (JSON)
GET  /  ou  /viewer    → raio-X visual do pipeline (read-only)
```

Corpo do turno (igual à Edge): `{ text? | audioBase64+mimeType, history?,
withSpeech?, voiceId?, modelId?, sttProvider?, tz? }` →
`{ reply, transcript, toolCalls, history, audioBase64?, encerrar }`.

## Estrutura

```
src/
  engine/     server.ts (Fastify) · turno.ts (orquestração) · auth.ts (JWT+RLS)
  nucleo/     definicao.ts (contrato da DefinicaoBot + validação)
  agente/     o "bloco agente-llm" portado da Edge agente-turno:
              provedores (STT/TTS/LLM/embed + ledger) · runner (18 tools) ·
              tools-catalogo · prompt · nucleo (helpers puros) · tipos
definicoes/   secretario-gestao.json  ← a definição (fonte da verdade na Fase 1)
apps/viewer/  index.html              ← viewer read-only do pipeline
test/         dialogos.test.ts        ← suíte de diálogos (unit + integração)
```

> Nesta fase os "blocos" ainda são módulos internos (`src/agente/*`). A extração
> em pacotes publicados (`packages/blocos/*`) e o catálogo `block_registry` vêm
> nas fases seguintes — ver `docs/LYRA-PLANO.md`.

## Rodar local

Pré-requisitos: **Docker Desktop** (ou Node 20+). Credenciais = as MESMAS que a
Edge `agente-turno` já usa hoje.

```bash
cp .env.example .env      # e preencha SUPABASE_ANON_KEY + chaves de IA
docker compose -f docker-compose.dev.yml up
# engine em http://localhost:8787  ·  viewer em http://localhost:8787/
```

Sem Docker:

```bash
npm install
npm run dev
```

Testes (os unitários rodam sem segredos e provam a fidelidade do port):

```bash
npm test
# integração ponta a ponta (engine viva):
LYRA_URL=http://localhost:8787 TEST_JWT=<jwt-de-usuario> npm run test:dialogos
```

## Ir para a VPS

`docker compose -f docker-compose.dev.yml up` prova localmente; a promoção para a
VPS é a mesma imagem + proxy/HTTPS + `LYRA_URL` na Vercel. Passo a passo em
`docs/LYRA-PLANO.md` §2.1.

## Regra de ouro

Herdada da Gestão e inegociável: **a IA nunca calcula número** — contagens,
capacidade e valores vêm de RPCs SQL determinísticas; o LLM só redige.
