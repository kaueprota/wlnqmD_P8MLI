// ─────────────────────────────────────────────────────────────────────────────
// Provedores de IA da porta Deno — STT (Deepgram nova-3 titular + ElevenLabs
// Scribe reserva), TTS (ElevenLabs), LLM (OpenRouter) e embeddings (Edge
// `embed`), TODOS com o ledger do Painel de Consumo (`uso_eventos`).
//
// Porta de: src/lib/ai/{deepgram,elevenlabs,stt,openrouter}.ts + a instrumentação
// de src/lib/ai/transport.ts e a oralização de src/lib/ai/agente-client.ts.
// As chaves vêm dos SECRETS da função (nunca do cliente).
// ─────────────────────────────────────────────────────────────────────────────
import type { ChatMessage, OpenRouterChatResponse, Supa, ToolSchema } from "./tipos.ts";
import {
  bytesParaBase64,
  custoDeepgram,
  custoElevenlabs,
  custoElevenlabsStt,
  custoEmbedding,
  custoLLMFallback,
  marcarCacheDeSistema,
  paraFala,
} from "./nucleo.ts";

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const DEEPGRAM_URL = "https://api.deepgram.com/v1/listen";
const ELEVENLABS_BASE = "https://api.elevenlabs.io/v1";

function env(name: string): string | undefined {
  const v = process.env[name];
  return v && v.trim() ? v : undefined;
}

function envRequired(name: string): string {
  const v = env(name);
  if (!v) throw new Error(`${name} ausente nos secrets da função agente-turno.`);
  return v;
}

// ─── Ledger (Painel de Consumo) — best-effort, nunca quebra o turno ──────────
export type Provedor = "openrouter" | "openai" | "elevenlabs" | "deepgram";

export interface UsoEvento {
  funcao: string;
  provedor: Provedor;
  modelo?: string | null;
  tokens_in?: number;
  tokens_out?: number;
  /** Unidade não-token: caracteres (voz) ou segundos (transcrição). */
  unidades?: number;
  custo_usd?: number;
  meta?: Record<string, unknown> | null;
}

/** `user_id` NÃO é enviado: a coluna tem default `auth.uid()` (JWT do turno). */
export async function registrarUso(supa: Supa, ev: UsoEvento): Promise<void> {
  try {
    const { error } = await supa.from("uso_eventos").insert({
      funcao: ev.funcao || "desconhecida",
      provedor: ev.provedor,
      modelo: ev.modelo ?? null,
      tokens_in: Math.max(0, Math.round(ev.tokens_in ?? 0)),
      tokens_out: Math.max(0, Math.round(ev.tokens_out ?? 0)),
      unidades: ev.unidades ?? 0,
      custo_usd: ev.custo_usd ?? 0,
      meta: ev.meta ?? null,
    });
    if (error) console.warn("[registrarUso]", error.message);
  } catch (e) {
    console.warn("[registrarUso]", e);
  }
}

// No browser/Tauri o fire-and-forget do ledger sempre completa (processo vive);
// no Edge Runtime, promise pendente após a Response PODE ser morta com o worker
// (o mesmo padrão que exigiu waitUntil no github-webhook). Então: cada registro
// entra numa fila de pendências e o index.ts a entrega ao EdgeRuntime.waitUntil
// antes de responder — o turno não espera o insert, mas o insert não se perde.
const pendentesLedger: Promise<unknown>[] = [];

/** Registra o uso SEM bloquear o turno (a pendência é aguardada via waitUntil). */
function registrarUsoBg(supa: Supa, ev: UsoEvento): void {
  pendentesLedger.push(registrarUso(supa, ev));
}

/** Acrescenta uma promise avulsa à fila (ex.: oralização órfã do Promise.race). */
export function registrarPendente(p: Promise<unknown>): void {
  pendentesLedger.push(p);
}

/**
 * Aguarda TODAS as pendências do ledger (inclusive as que nascerem enquanto
 * espera — ex.: o insert de uma oralização que perdeu o race do timeout).
 */
export async function aguardarLedger(): Promise<void> {
  while (pendentesLedger.length) {
    await Promise.allSettled(pendentesLedger.splice(0));
  }
}

// ─── STT — Deepgram nova-3 (titular) + ElevenLabs Scribe (reserva) ───────────
export interface SttResult {
  text: string;
  language?: string;
  duration?: number;
  /** Quem transcreveu de fato — decide o preço no ledger. */
  provedor: "elevenlabs" | "deepgram";
  modelo?: string;
}

export interface SttOptions {
  language?: string;
  mimeType?: string;
  /** Keyterm Prompting — só tem efeito no Deepgram (o Scribe ignora). */
  keyterms?: string[];
  /** Provedor preferido (o outro vira reserva). Padrão: Deepgram. */
  provedor?: "elevenlabs" | "deepgram";
}

async function viaDeepgram(bytes: Uint8Array<ArrayBuffer>, options: SttOptions): Promise<SttResult> {
  const key = envRequired("DEEPGRAM_API_KEY");
  const model = env("DEEPGRAM_MODEL") ?? "nova-3";
  if (bytes.byteLength === 0) {
    throw new Error("Áudio vazio — nada foi gravado (toque e segure para falar).");
  }
  // Remove o sufixo ";codecs=opus" — o Deepgram quer o container puro.
  const rawType = options.mimeType || "audio/webm";
  const contentType = rawType.split(";")[0].trim() || "audio/webm";

  const params = new URLSearchParams({
    model,
    smart_format: "true",
    punctuate: "true",
  });
  if (options.language) params.set("language", options.language);
  for (const t of options.keyterms ?? []) {
    const term = t.trim();
    if (term) params.append("keyterm", term);
  }

  const res = await fetch(`${DEEPGRAM_URL}?${params.toString()}`, {
    method: "POST",
    headers: {
      authorization: `Token ${key}`,
      "content-type": contentType,
    },
    body: bytes,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Deepgram falhou (${res.status}): ${text || res.statusText}`);
  }

  const payload = (await res.json()) as {
    metadata?: { duration?: number };
    results?: { channels?: Array<{ alternatives?: Array<{ transcript?: string }> }> };
  };

  return {
    text: payload.results?.channels?.[0]?.alternatives?.[0]?.transcript ?? "",
    language: options.language,
    duration: payload.metadata?.duration,
    provedor: "deepgram",
    modelo: model,
  };
}

async function viaScribe(bytes: Uint8Array<ArrayBuffer>, options: SttOptions): Promise<SttResult> {
  const key = envRequired("ELEVENLABS_API_KEY");
  const model = env("ELEVENLABS_STT_MODEL_ID") ?? "scribe_v1";
  const mime = options.mimeType || "audio/webm";
  if (bytes.byteLength === 0) {
    throw new Error("Áudio vazio — nada foi gravado (toque e segure para falar).");
  }
  const blob = new Blob([bytes], { type: mime });

  const form = new FormData();
  form.append("model_id", model);
  form.append("file", blob, "audio");
  // Sem eventos de áudio: "(laughter)" no meio de um comando só atrapalha o LLM.
  form.append("tag_audio_events", "false");
  if (options.language) form.append("language_code", options.language);

  const res = await fetch(`${ELEVENLABS_BASE}/speech-to-text`, {
    method: "POST",
    headers: { "xi-api-key": key },
    body: form,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`Scribe falhou (${res.status}): ${text || res.statusText}`);
  }

  const payload = (await res.json()) as {
    language_code?: string;
    text?: string;
    words?: Array<{ end?: number }>;
  };
  // O Scribe não devolve `duration`; o fim da última palavra é a melhor medida.
  let duration: number | undefined;
  for (let i = (payload.words?.length ?? 0) - 1; i >= 0; i--) {
    const end = payload.words?.[i]?.end;
    if (typeof end === "number" && end > 0) {
      duration = end;
      break;
    }
  }
  return {
    text: (payload.text ?? "").trim(),
    language: payload.language_code ?? options.language,
    duration,
    provedor: "elevenlabs",
    modelo: model,
  };
}

/** Titular → reserva (espelha src/lib/ai/stt.ts) + ledger por provedor real. */
export async function transcribeAudio(
  supa: Supa,
  bytes: Uint8Array<ArrayBuffer>,
  options: SttOptions = {},
  funcao = "transcricao"
): Promise<SttResult> {
  const [titular, reserva] =
    options.provedor === "elevenlabs" ? [viaScribe, viaDeepgram] : [viaDeepgram, viaScribe];
  let r: SttResult;
  try {
    r = await titular(bytes, options);
  } catch (e) {
    console.warn("[stt] provedor titular falhou, caindo no reserva:", e);
    r = await reserva(bytes, options);
  }
  const segundos = r.duration ?? 0;
  registrarUsoBg(supa, {
    funcao,
    provedor: r.provedor,
    modelo: r.modelo ?? null,
    unidades: segundos,
    custo_usd: r.provedor === "deepgram" ? custoDeepgram(segundos) : custoElevenlabsStt(segundos),
    meta: r.language ? { language: r.language } : null,
  });
  return r;
}

// ─── TTS (ElevenLabs) ────────────────────────────────────────────────────────
export interface SynthesisResult {
  audioBase64: string;
  mimeType: string;
}

export async function synthesizeSpeech(
  supa: Supa,
  text: string,
  opts: { voiceId?: string | null; modelId?: string | null; funcao?: string } = {}
): Promise<SynthesisResult> {
  const key = envRequired("ELEVENLABS_API_KEY");
  const voice = opts.voiceId || envRequired("ELEVENLABS_VOICE_ID");
  const modelId = opts.modelId || env("ELEVENLABS_MODEL_ID") || "eleven_flash_v2_5";
  // Eleven v3 usa MODOS de estabilidade (0.0 Creative / 0.5 Natural / 1.0 Robust)
  // e ignora `style`; mandamos "Creative" — é o modo que REAGE às audio tags.
  // Flash/Multilingual usam o preset expressivo (stability baixa + style).
  const isV3 = modelId.includes("v3");
  const voiceSettings = isV3
    ? { stability: 0.0, similarity_boost: 0.75, use_speaker_boost: true }
    : { stability: 0.3, similarity_boost: 0.75, style: 0.5, use_speaker_boost: true };

  const res = await fetch(
    `${ELEVENLABS_BASE}/text-to-speech/${voice}?output_format=mp3_44100_128`,
    {
      method: "POST",
      headers: {
        "xi-api-key": key,
        "content-type": "application/json",
        accept: "audio/mpeg",
      },
      body: JSON.stringify({ text, model_id: modelId, voice_settings: voiceSettings }),
    }
  );

  if (!res.ok) {
    const t = await res.text().catch(() => "");
    throw new Error(`ElevenLabs falhou (${res.status}): ${t || res.statusText}`);
  }

  const bytes = await res.arrayBuffer();
  // Ledger: ElevenLabs cobra por CARACTERE (créditos/char dependem do modelo).
  registrarUsoBg(supa, {
    funcao: opts.funcao ?? "tts",
    provedor: "elevenlabs",
    modelo: modelId,
    unidades: text.length,
    custo_usd: custoElevenlabs(text.length, modelId),
    meta: opts.voiceId ? { voice_id: opts.voiceId } : null,
  });
  return { audioBase64: bytesParaBase64(bytes), mimeType: "audio/mpeg" };
}

// ─── LLM (OpenRouter) ────────────────────────────────────────────────────────
export interface ChatRequest {
  messages: ChatMessage[];
  tools?: ToolSchema[];
  tool_choice?: "auto" | "none" | { type: "function"; function: { name: string } };
  temperature?: number;
  max_tokens?: number;
  model?: string;
  /** Rótulo da função p/ o Painel de Consumo (não é enviado ao OpenRouter). */
  funcao?: string;
}

export async function chatCompletion(supa: Supa, req: ChatRequest): Promise<OpenRouterChatResponse> {
  const key = envRequired("OPENROUTER_API_KEY");
  const { funcao = "agente_chat", ...rest } = req;
  const model = rest.model ?? env("OPENROUTER_MODEL") ?? "anthropic/claude-sonnet-4.6";

  const res = await fetch(OPENROUTER_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${key}`,
      "http-referer": "https://redlaunch.app",
      "x-title": "RedLaunch Command Center",
    },
    body: JSON.stringify({
      model,
      // Cacheia ferramentas + SYSTEM_PROMPT (bloco fixo ~10k tokens). Só o 1º
      // system é marcado; o contexto volátil do turno fica fora do cache.
      messages: marcarCacheDeSistema(rest.messages),
      tools: rest.tools,
      tool_choice: rest.tool_choice ?? (rest.tools ? "auto" : undefined),
      temperature: rest.temperature ?? 0.3,
      max_tokens: rest.max_tokens ?? 1024,
      // Contabilidade: o OpenRouter devolve o CUSTO real (usage.cost) — a fonte
      // do custo do LLM no Painel de Consumo (nada estimado).
      usage: { include: true },
    }),
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`OpenRouter falhou (${res.status}): ${text || res.statusText}`);
  }

  const out = (await res.json()) as OpenRouterChatResponse;

  // Ledger (best-effort): 1 linha por ida ao LLM. O agente faz várias por turno
  // (tool calls) → granularidade fina de propósito.
  const u = out.usage;
  const tin = u?.prompt_tokens ?? 0;
  const tout = u?.completion_tokens ?? 0;
  registrarUsoBg(supa, {
    funcao,
    provedor: "openrouter",
    modelo: out.model ?? model,
    tokens_in: tin,
    tokens_out: tout,
    custo_usd: typeof u?.cost === "number" ? u.cost : custoLLMFallback(out.model ?? model, tin, tout),
    meta: out.id ? { generation_id: out.id } : null,
  });

  return out;
}

// ─── Embeddings (Edge Function `embed`) — com ledger ─────────────────────────
const MODELO_EMBED = "text-embedding-3-small";

/**
 * Gera o embedding (1536) via a Edge `embed`, registrando o consumo (espelha
 * gerarEmbedding de src/lib/ai/embeddings.ts). Null se indisponível/vazio.
 */
export async function gerarEmbedding(
  supa: Supa,
  texto: string,
  funcao = "embed"
): Promise<number[] | null> {
  const t = texto.trim();
  if (!t) return null;
  try {
    const { data, error } = await supa.functions.invoke("embed", { body: { input: t } });
    if (error) {
      // A causa REAL (ex.: "OpenAI 429: insufficient_quota") vem no CORPO da
      // resposta da função — o error.message é genérico. Extrai pro console.
      let detalhe = error.message ?? String(error);
      const ctx = (error as { context?: { text?: () => Promise<string> } }).context;
      if (ctx?.text) {
        try {
          detalhe = await ctx.text();
        } catch {
          /* mantém o message genérico */
        }
      }
      console.warn("[embed] falhou →", detalhe);
      return null;
    }
    const emb = (data as { embedding?: number[] } | null)?.embedding;
    if (!Array.isArray(emb) || emb.length === 0) return null;
    const real = Number((data as { usage?: { total_tokens?: number } } | null)?.usage?.total_tokens ?? 0);
    const tokens = real > 0 ? real : Math.ceil(t.length / 4);
    registrarUsoBg(supa, {
      funcao,
      provedor: "openai",
      modelo: MODELO_EMBED,
      tokens_in: tokens,
      custo_usd: custoEmbedding(tokens, MODELO_EMBED),
      meta: real > 0 ? null : { estimado: true },
    });
    return emb;
  } catch (e) {
    console.warn("[embed]", e);
    return null;
  }
}

// ─── Oralização + síntese (src/lib/ai/agente-client.ts) ──────────────────────
const ORALIZE_TIMEOUT_MS = 5000;

// Tags "raras" de imperfeição humana (v3). Uma delas é SORTEADA por turno com
// baixa probabilidade — tosse/espirro aparecem de vez em quando, não como tique.
const TAGS_RARAS = ["[coughs]", "[sneezes]", "[sniffs]", "[clears throat]"] as const;
const CHANCE_TAG_RARA = 0.15;

/**
 * "Oraliza" o texto: uma LLM barata reescreve para soar como FALA natural em
 * pt-BR e — quando `comTags` — insere audio tags do v3 e imperfeições humanas.
 * Retorna null em falha/timeout (o chamador usa o texto limpo).
 */
async function oralizar(supa: Supa, texto: string, comTags: boolean, modelo: string): Promise<string | null> {
  const tagRara =
    comTags && Math.random() < CHANCE_TAG_RARA
      ? TAGS_RARAS[Math.floor(Math.random() * TAGS_RARAS.length)]
      : null;
  const regras = [
    'Você reescreve um texto para ser FALADO em voz alta por uma assistente pt-BR (tom de copiloto, próxima do "Comandante").',
    "REGRAS:",
    "- REGRA DE OURO: você só muda o RITMO e o SOM, NUNCA o CONTEÚDO. NÃO invente, negue, remova nem distorça informação; NÃO adicione opiniões, ressalvas nem avisos de segurança. Se o texto pede um e-mail, a fala pede o MESMO e-mail — jamais troque por \"não conheço isso\" ou \"questão de segurança\". Nomes próprios (ApolloOS, Eletronados) permanecem EXATOS.",
    '- Mantenha TODOS os fatos, nomes e NÚMEROS — mas escreva os números POR EXTENSO (ex.: "44" vira "quarenta e quatro"; "74,5h" vira "setenta e quatro horas e meia"; "8h" vira "oito horas"). NUNCA altere um valor.',
    "- Fala natural e fluida: contrações (tá, pra, dá pra), conectores (olha, então), frases curtas. Nada de listas.",
    "- SEM markdown, SEM emojis, SEM símbolos soltos.",
    comTags
      ? [
          "- Soe HUMANA, não perfeita: uma hesitação leve onde cabe (\"hum…\", \"é…\", \"deixa eu ver…\"), reticências (…) como respiro no meio da frase, uma auto-correção curta de vez em quando (\"são quarenta e… é, quarenta e quatro\"). No máximo uma ou duas dessas por resposta — sutileza.",
          "- Insira 1 a 3 audio tags entre colchetes, EM INGLÊS (são instruções de som pro sintetizador, não são lidas): [sighs], [exhales], [chuckles], [laughs], [whispers], [curious], [excited]. Use onde um humano faria o som de verdade: [sighs] pra notícia chata, [chuckles] pra algo leve, [exhales] antes de um número grande. Nunca duas tags coladas.",
          tagRara
            ? `- Neste turno, inclua UMA vez a tag ${tagRara} num ponto natural da fala (começo ou entre frases), seguida de uma retomada curta tipo "desculpa" ou "continuando".`
            : "- NÃO use tosse, espirro nem pigarro neste turno.",
        ].join("\n")
      : "- NÃO use colchetes nem tags.",
    "Responda SOMENTE com o texto falado final — sem aspas, sem explicações.",
  ].join("\n");

  const pedido = chatCompletion(supa, {
    messages: [
      { role: "system", content: regras },
      { role: "user", content: texto },
    ],
    // Temperatura mais alta = mais variedade nas hesitações/tags (menos "decoreba").
    temperature: 0.8,
    max_tokens: 380,
    model: modelo,
    funcao: "oralizacao",
  })
    .then((r) => {
      const out = (r.choices?.[0]?.message?.content ?? "").trim();
      // Remove aspas acidentais nas pontas.
      return out.replace(/^["'“”«»\s]+|["'“”«»\s]+$/g, "") || null;
    })
    .catch(() => null);

  // Timeout defensivo: se demorar, seguimos com o texto limpo (sem travar o
  // turno). O pedido que PERDE o race vira órfão — entra na fila de pendências
  // para o waitUntil não deixar o worker morrer antes do ledger dele gravar.
  registrarPendente(pedido);
  const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), ORALIZE_TIMEOUT_MS));
  return Promise.race([pedido, timeout]);
}

/**
 * Prepara o texto FINAL para o TTS. No modo Expressivo (v3, `keepTags`) oraliza
 * (fala natural + audio tags), com fallback ao texto limpo. No Flash, vai direto.
 */
async function prepararFala(
  supa: Supa,
  texto: string,
  keepTags: boolean,
  modeloOralize: string
): Promise<string> {
  if (keepTags) {
    const oral = await oralizar(supa, texto, true, modeloOralize);
    if (oral) return paraFala(oral, true);
  }
  return paraFala(texto, keepTags);
}

/** Oraliza (se v3) + sintetiza a voz do turno. */
export async function sintetizarFala(
  supa: Supa,
  finalText: string,
  opts: { keepTags: boolean; voiceId?: string | null; modelId?: string | null; modeloOralize: string }
): Promise<SynthesisResult> {
  const falaTexto = await prepararFala(supa, finalText, opts.keepTags, opts.modeloOralize);
  return await synthesizeSpeech(supa, falaTexto, {
    voiceId: opts.voiceId,
    modelId: opts.modelId,
  });
}
