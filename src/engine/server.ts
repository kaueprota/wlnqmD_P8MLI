// ─────────────────────────────────────────────────────────────────────────────
// Engine Lyra — servidor HTTP (Fastify).
//
// Carrega as definições de bot (definicoes/*.json), e para cada turno:
//   POST /turno[/:botId]  → autentica (JWT) → processa → devolve {reply, audio…}
//                           e esvazia a fila do ledger DEPOIS de responder.
//   GET  /saude           → status da engine, Redis e presença das env de IA.
//   GET  /definicao/:botId→ a definição (consumida pelo viewer).
//   GET  /  (e /viewer)   → viewer read-only do pipeline (apps/viewer).
//
// Contrato do /turno é o MESMO da Edge `agente-turno` — migrar o app é trocar a
// URL atrás da flag NEXT_PUBLIC_AGENTE_BACKEND (ver docs/LYRA-PLANO.md §2.1).
// ─────────────────────────────────────────────────────────────────────────────
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import dotenv from "dotenv";
import Fastify from "fastify";
import cors from "@fastify/cors";
import fastifyStatic from "@fastify/static";
import {
  validarDefinicao,
  podeExecutar,
  comDefaultsRuntime,
  type DefinicaoBot,
} from "../nucleo/definicao.ts";
import { autenticarTurno } from "./auth.ts";
import { processarTurno, type TurnoBody } from "./turno.ts";
import { aguardarLedger } from "../agente/provedores.ts";
import { TOOLS } from "../agente/tools-catalogo.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const RAIZ = join(__dirname, "..", "..");
const DIR_DEFINICOES = join(RAIZ, "definicoes");
const DIR_TEMPLATES = join(RAIZ, "templates");
const DIR_FLUXOS = join(RAIZ, "fluxos");
const DIR_AUTOMACOES = join(RAIZ, "automacoes");
const DIR_VIEWER = join(RAIZ, "apps", "viewer");
const DIR_EDITOR = join(RAIZ, "apps", "editor", "dist");

// Carrega o .env por caminho ABSOLUTO (relativo ao repo, não ao cwd) — funciona
// igual rodando via `tsx`, background, Docker ou na VPS. (Vars já presentes no
// ambiente têm precedência: o Docker Compose injeta REDIS_URL, por exemplo.)
dotenv.config({ path: join(RAIZ, ".env") });

// ── Carrega JSONs de um diretório (definições ou moldes) ─────────────────────
function carregarPasta(dir: string): Map<string, DefinicaoBot> {
  const mapa = new Map<string, DefinicaoBot>();
  if (!existsSync(dir)) return mapa;
  for (const arq of readdirSync(dir)) {
    if (!arq.endsWith(".json")) continue;
    try {
      const bruto = JSON.parse(readFileSync(join(dir, arq), "utf8"));
      const def = comDefaultsRuntime(validarDefinicao(bruto));
      mapa.set(def.id, def);
    } catch (e) {
      console.error(`[${dir}] falha ao carregar ${arq}:`, e instanceof Error ? e.message : e);
    }
  }
  return mapa;
}

let definicoes = carregarPasta(DIR_DEFINICOES);
const templates = carregarPasta(DIR_TEMPLATES);
const BOT_PADRAO = process.env.LYRA_BOT_PADRAO || "secretario-gestao";

/** Carrega JSONs "crus" (fluxos padrão, automações) — sem schema de bot. */
function carregarJsonsCrus(dir: string): any[] {
  if (!existsSync(dir)) return [];
  const itens: any[] = [];
  for (const arq of readdirSync(dir)) {
    if (!arq.endsWith(".json")) continue;
    try {
      itens.push(JSON.parse(readFileSync(join(dir, arq), "utf8")));
    } catch (e) {
      console.error(`[${dir}] falha ao carregar ${arq}:`, e instanceof Error ? e.message : e);
    }
  }
  return itens;
}
let fluxos = carregarJsonsCrus(DIR_FLUXOS);
const automacoes = carregarJsonsCrus(DIR_AUTOMACOES);

/** Quantos funcionários referenciam um fluxo padrão (a propagação em números). */
function usadoPor(fluxoId: string): string[] {
  return [...definicoes.values()].filter((d) => (d.fluxos ?? []).includes(fluxoId)).map((d) => d.id);
}

/** Cartão resumido para a galeria. */
function cartao(def: DefinicaoBot) {
  return {
    id: def.id,
    nome: def.nome,
    descricao: def.descricao ?? "",
    icone: def.icone ?? "🤖",
    podeExecutar: podeExecutar(def),
    ativo: def.ativo !== false,
    origemTemplate: def.origemTemplate,
  };
}

// ── Logs de turnos (em memória, como o painel de execuções do n8n) ───────────
interface LogTurno {
  ts: number;
  botId: string;
  status: "ok" | "erro";
  transcript?: string;
  reply?: string;
  tools?: string[];
  erro?: string;
  ms?: number;
}
const LOGS: LogTurno[] = [];
function registrarLog(l: Omit<LogTurno, "ts">) {
  LOGS.unshift({ ...l, ts: Date.now() });
  if (LOGS.length > 300) LOGS.pop();
}

const app = Fastify({ logger: { transport: { target: "pino-pretty" } } });
await app.register(cors, {
  origin: true,
  methods: ["GET", "POST", "PUT", "OPTIONS"],
  allowedHeaders: ["authorization", "content-type", "apikey", "x-client-info"],
});

// Editor visual (React Flow) buildado — servido em /editor. Rode `npm run build:editor`.
if (existsSync(DIR_EDITOR)) {
  await app.register(fastifyStatic, { root: DIR_EDITOR, prefix: "/editor/", decorateReply: false });
  // Preserva a query (?bot=...) ao redirecionar /editor → /editor/.
  app.get("/editor", (req, reply) => {
    const i = req.url.indexOf("?");
    reply.redirect("/editor/" + (i >= 0 ? req.url.slice(i) : ""));
  });
} else {
  app.get("/editor", (_req, reply) =>
    reply.code(503).type("text/html").send("<p>Editor não buildado. Rode <code>npm run build:editor</code>.</p>")
  );
}

// ── Saúde ───────────────────────────────────────────────────────────────────
app.get("/saude", async () => {
  const envIA = {
    OPENROUTER_API_KEY: !!process.env.OPENROUTER_API_KEY,
    DEEPGRAM_API_KEY: !!process.env.DEEPGRAM_API_KEY,
    ELEVENLABS_API_KEY: !!process.env.ELEVENLABS_API_KEY,
    SUPABASE_URL: !!process.env.SUPABASE_URL,
    SUPABASE_ANON_KEY: !!process.env.SUPABASE_ANON_KEY,
  };
  let redis: "ok" | "off" | "erro" = "off";
  if (process.env.REDIS_URL) {
    try {
      const { default: IORedis } = await import("ioredis");
      const r = new IORedis(process.env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1 });
      await r.connect();
      await r.ping();
      redis = "ok";
      r.disconnect();
    } catch {
      redis = "erro";
    }
  }
  return {
    ok: true,
    bots: [...definicoes.keys()],
    botPadrao: BOT_PADRAO,
    redis,
    envIA,
  };
});

// ── Galeria de bots ──────────────────────────────────────────────────────────
app.get("/bots", async () => [...definicoes.values()].map(cartao));

// ── Moldes (templates) disponíveis para criar um novo ────────────────────────
app.get("/templates", async () => [...templates.values()].map(cartao));

// ── Fluxos padrão (módulos compartilhados) + quantos funcionários usam cada ──
app.get("/fluxos", async () =>
  fluxos.map((f) => ({ ...f, usadoPor: usadoPor(f.id) }))
);
app.get<{ Params: { id: string } }>("/fluxo/:id", async (req, reply) => {
  const f = fluxos.find((x) => x.id === req.params.id);
  if (!f) return reply.code(404).send({ error: `Fluxo "${req.params.id}" não encontrado.` });
  return { ...f, usadoPor: usadoPor(f.id) };
});

// ── Editar um fluxo padrão → PROPAGA para todos que o referenciam ────────────
// Como os funcionários apontam para o fluxo por ID (não copiam), persistir o
// fluxo aqui muda o comportamento de todos de uma vez. É o "anti-n8n" na prática.
interface EdicaoFluxo {
  nome?: string;
  descricao?: string;
  icone?: string;
  /** Blocos com params editados (substitui os params por bloco). */
  blocos?: Array<{ bloco: string; status?: string; params?: Record<string, unknown> }>;
}
app.put<{ Params: { id: string }; Body: EdicaoFluxo }>("/fluxo/:id", async (req, reply) => {
  const f = fluxos.find((x) => x.id === req.params.id);
  if (!f) return reply.code(404).send({ error: `Fluxo "${req.params.id}" não encontrado.` });
  const e = req.body ?? {};

  if (typeof e.nome === "string" && e.nome.trim()) f.nome = e.nome.trim();
  if (typeof e.descricao === "string") f.descricao = e.descricao.trim();
  if (typeof e.icone === "string" && e.icone.trim()) f.icone = e.icone.trim();
  if (Array.isArray(e.blocos)) {
    // Casa por nome de bloco preservando ordem/estrutura originais.
    f.blocos = (f.blocos ?? []).map((orig: any) => {
      const edit = e.blocos!.find((b) => b.bloco === orig.bloco);
      return edit?.params ? { ...orig, params: edit.params } : orig;
    });
  }

  writeFileSync(join(DIR_FLUXOS, `${f.id}.json`), JSON.stringify(f, null, 2) + "\n", "utf8");
  fluxos = carregarJsonsCrus(DIR_FLUXOS);
  const afetados = usadoPor(f.id);
  app.log.info(`fluxo padrão editado: ${f.id} → propagado para ${afetados.length} funcionário(s)`);
  const atual = fluxos.find((x) => x.id === f.id);
  return { ...atual, usadoPor: afetados };
});

// ── Automações (genéricas — conceito/em construção) ──────────────────────────
app.get("/automacoes", async () => automacoes);

// ── Logs de turnos de um bot (painel de execuções) ───────────────────────────
app.get<{ Params: { botId: string } }>("/logs/:botId", async (req) =>
  LOGS.filter((l) => l.botId === req.params.botId).slice(0, 40)
);

// ── Catálogo de BLOCOS (a paleta do editor de canvas) ────────────────────────
const catalogoBlocos: any[] = (() => {
  try {
    return JSON.parse(readFileSync(join(RAIZ, "blocos-catalogo.json"), "utf8"));
  } catch {
    return [];
  }
})();
app.get("/blocos", async () => catalogoBlocos);

// ── Definição de um bot (para o viewer desenhar o pipeline) ──────────────────
app.get<{ Params: { botId: string } }>("/definicao/:botId", async (req, reply) => {
  const def = definicoes.get(req.params.botId);
  if (!def) return reply.code(404).send({ error: `Bot "${req.params.botId}" não encontrado.` });
  return def;
});

// ── Editar parâmetros de um bot (manutenção pela tela) ───────────────────────
// Aceita só campos CONHECIDOS (defesa contra escrita arbitrária) e persiste.
interface EdicaoBot {
  nome?: string;
  descricao?: string;
  icone?: string;
  ativo?: boolean;
  sttProvedor?: "deepgram" | "elevenlabs";
  modeloRapido?: string;
  modeloPensante?: string;
  maxToolTurns?: number;
  temperatura?: number;
  maxTokens?: number;
  ttsProvedor?: string;
  /** Pipeline montado no editor de canvas (nós + params). */
  pipeline?: any[];
  /** IDs de fluxos padrão referenciados (adicionados no canvas). */
  fluxos?: string[];
  /** Posições dos nós no canvas {i:{x,y}}. */
  layout?: Record<string, { x: number; y: number }>;
}
app.put<{ Params: { botId: string }; Body: EdicaoBot }>("/definicao/:botId", async (req, reply) => {
  const def = definicoes.get(req.params.botId);
  if (!def) return reply.code(404).send({ error: `Bot "${req.params.botId}" não encontrado.` });
  const e = req.body ?? {};

  if (typeof e.nome === "string" && e.nome.trim()) def.nome = e.nome.trim();
  if (typeof e.descricao === "string") def.descricao = e.descricao.trim();
  if (typeof e.icone === "string" && e.icone.trim()) def.icone = e.icone.trim();
  if (typeof e.ativo === "boolean") def.ativo = e.ativo;
  if (e.sttProvedor === "deepgram" || e.sttProvedor === "elevenlabs") {
    def.entrada ??= {};
    def.entrada.stt = { provedorPadrao: e.sttProvedor };
  }
  if (def.cerebro) {
    if (typeof e.modeloRapido === "string" && e.modeloRapido.trim()) {
      def.cerebro.modelos ??= { rapido: "", pensante: "" };
      def.cerebro.modelos.rapido = e.modeloRapido.trim();
    }
    if (typeof e.modeloPensante === "string" && e.modeloPensante.trim()) {
      def.cerebro.modelos ??= { rapido: "", pensante: "" };
      def.cerebro.modelos.pensante = e.modeloPensante.trim();
    }
    if (Number.isFinite(e.maxToolTurns)) def.cerebro.maxToolTurns = Math.min(8, Math.max(1, Math.round(e.maxToolTurns!)));
    if (Number.isFinite(e.temperatura)) def.cerebro.temperatura = Math.min(1, Math.max(0, e.temperatura!));
    if (Number.isFinite(e.maxTokens)) def.cerebro.maxTokens = Math.min(8192, Math.max(256, Math.round(e.maxTokens!)));
  }
  if (typeof e.ttsProvedor === "string" && e.ttsProvedor.trim()) {
    def.saida ??= {};
    def.saida.tts = { provedor: e.ttsProvedor.trim() };
  }
  if (Array.isArray(e.pipeline)) def.pipeline = e.pipeline;
  if (Array.isArray(e.fluxos)) def.fluxos = e.fluxos.filter((x) => typeof x === "string");
  if (e.layout && typeof e.layout === "object") (def as any).layout = e.layout;

  try {
    validarDefinicao(def);
  } catch (err) {
    return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
  }
  writeFileSync(join(DIR_DEFINICOES, `${def.id}.json`), JSON.stringify(def, null, 2) + "\n", "utf8");
  definicoes = carregarPasta(DIR_DEFINICOES);
  app.log.info(`bot editado: ${def.id}`);
  return definicoes.get(def.id);
});

// ── Criar um novo bot a partir de um molde ───────────────────────────────────
app.post<{ Body: { templateId?: string; blank?: boolean; id?: string; nome?: string; icone?: string } }>(
  "/bots",
  async (req, reply) => {
    const { templateId, blank, id, nome, icone } = req.body ?? {};

    const novoId = (id ?? "").trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{1,48}$/.test(novoId)) {
      return reply.code(400).send({
        error: "id inválido: use minúsculas, números e hífen (2–49 chars), ex.: 'atendimento-loja-x'.",
      });
    }
    if (definicoes.has(novoId) || existsSync(join(DIR_DEFINICOES, `${novoId}.json`))) {
      return reply.code(409).send({ error: `Já existe um bot com id "${novoId}".` });
    }

    let novo: DefinicaoBot;
    if (blank) {
      // Canvas em branco — o Comandante monta os nós na paleta do editor.
      novo = {
        id: novoId,
        nome: (nome ?? "").trim() || "Novo funcionário",
        icone: icone || "🤖",
        descricao: "",
        fonteDados: { supabase: "gestao", auth: "jwt-usuario" },
        fluxos: [],
        pipeline: [],
      };
    } else {
      const molde = templateId ? templates.get(templateId) : undefined;
      if (!molde) return reply.code(400).send({ error: `Molde "${templateId}" não encontrado.` });
      novo = {
        ...structuredClone(molde),
        id: novoId,
        nome: (nome ?? "").trim() || molde.nome.replace(/^Molde:?\s*/i, ""),
        icone: icone || molde.icone,
        origemTemplate: molde.id,
      };
    }
    writeFileSync(join(DIR_DEFINICOES, `${novoId}.json`), JSON.stringify(novo, null, 2) + "\n", "utf8");
    definicoes = carregarPasta(DIR_DEFINICOES); // recarrega para incluir o novo
    app.log.info(`novo bot criado: ${novoId}${blank ? " (em branco)" : ` (molde ${templateId})`}`);
    return reply.code(201).send(cartao(novo));
  }
);

// ── Catálogo de tools (para o viewer desenhar as ferramentas do cérebro) ─────
app.get<{ Params: { nome: string } }>("/catalogo-tools/:nome", async (req, reply) => {
  // Fase 0: só existe o catálogo do secretário ("tools-gestao").
  if (req.params.nome !== "tools-gestao") {
    return reply.code(404).send({ error: `Catálogo "${req.params.nome}" não encontrado.` });
  }
  return TOOLS.map((t) => ({
    nome: t.function.name,
    descricao: (t.function.description ?? "").split(/[.\n]/)[0].slice(0, 120),
  }));
});

// ── Turno (com botId explícito ou o padrão) ──────────────────────────────────
async function handlerTurno(botId: string, req: any, reply: any) {
  const def = definicoes.get(botId);
  if (!def) return reply.code(404).send({ error: `Bot "${botId}" não encontrado.` });
  if (def.ativo === false) {
    return reply.code(423).send({ error: `Funcionário "${botId}" está DESATIVADO.`, codigo: "desativado" });
  }
  if (!podeExecutar(def)) {
    return reply.code(422).send({
      error: `O bot "${botId}" ainda não é executável — seus blocos de canal/entrada são da Fase 3 (ver docs/LYRA-PLANO.md). Por ora é visualizável no viewer.`,
      codigo: "bot_nao_executavel",
    });
  }

  const auth = await autenticarTurno(def, req.headers["authorization"]);
  if (!auth) return reply.code(401).send({ error: "Não autenticado." });

  const t0 = Date.now();
  try {
    const out = await processarTurno(def, auth.supa, auth.userId, (req.body ?? {}) as TurnoBody);
    registrarLog({
      botId,
      status: "ok",
      transcript: out.transcript,
      reply: out.reply,
      tools: out.toolCalls.map((t) => t.name),
      ms: Date.now() - t0,
    });
    reply.send(out);
  } catch (e: any) {
    const status = typeof e?.status === "number" ? e.status : 500;
    registrarLog({ botId, status: "erro", erro: e?.message ?? String(e), ms: Date.now() - t0 });
    reply.code(status).send({ error: e?.message ?? String(e), ...(e?.codigo ? { codigo: e.codigo } : {}) });
  } finally {
    // O Painel de Consumo não pode perder linha: o insert não atrasa a resposta,
    // mas o processo (que no Node vive) esvazia a fila depois de responder.
    aguardarLedger().catch(() => {});
  }
}

app.post("/turno", (req, reply) => handlerTurno(BOT_PADRAO, req, reply));
app.post<{ Params: { botId: string } }>("/turno/:botId", (req, reply) =>
  handlerTurno(req.params.botId, req, reply)
);

// ── Viewer read-only (Fase 1: raio-X do pipeline) ────────────────────────────
function servirViewer(reply: any) {
  try {
    reply.type("text/html").send(readFileSync(join(DIR_VIEWER, "index.html"), "utf8"));
  } catch {
    reply.code(404).send("Viewer não encontrado.");
  }
}
app.get("/", (_req, reply) => servirViewer(reply));
app.get("/viewer", (_req, reply) => servirViewer(reply));

// ── Boot ─────────────────────────────────────────────────────────────────────
const PORTA = Number(process.env.PORT || 8787);
app
  .listen({ port: PORTA, host: "0.0.0.0" })
  .then(() => {
    app.log.info(`Lyra engine no ar :${PORTA} — bots: ${[...definicoes.keys()].join(", ") || "(nenhum)"}`);
  })
  .catch((e) => {
    app.log.error(e);
    process.exit(1);
  });
