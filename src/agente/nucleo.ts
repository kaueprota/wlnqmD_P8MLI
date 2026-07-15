// ─────────────────────────────────────────────────────────────────────────────
// Núcleo PURO da porta Deno do Funcionário Digital — helpers sem I/O, portados
// verbatim (salvo notas) de:
//   • src/features/abas/resolver.ts        (resolverAbaPorNome)
//   • src/features/agenda/agendar-core.ts  (normalizarBloco, recorrência, extração)
//   • src/features/issues/rollup.ts        (horasBasePorPeso)
//   • src/lib/ai/cache-prompt.ts           (marcarCacheDeSistema)
//   • src/lib/ai/precos.ts                 (custos por provedor)
//   • src/lib/ai/agente-client.ts          (limparParaFala, paraFala, escolherModelo)
//   • src/features/agente/use-agente.ts    (ehPedidoDeEncerrar)
// NOTA de timezone: no servidor, "hoje" NÃO é a data UTC — é a data no fuso do
// Comandante (padrão America/Sao_Paulo). Use dataLocal(tz)/diaLocalHoje(tz).
// ─────────────────────────────────────────────────────────────────────────────
import type { ChatMessage, MensagemWire } from "./tipos.ts";

// ─── Prompt caching (Anthropic via OpenRouter) ───────────────────────────────
/**
 * Marca o PRIMEIRO system message com `cache_control` ephemeral. Idempotente: se
 * o content já não for string (já marcado), devolve a mensagem intacta.
 */
export function marcarCacheDeSistema(messages: ChatMessage[]): MensagemWire[] {
  let marcado = false;
  return messages.map((m): MensagemWire => {
    if (marcado || m.role !== "system" || typeof m.content !== "string") return m;
    marcado = true;
    return {
      ...m,
      content: [{ type: "text", text: m.content, cache_control: { type: "ephemeral" } }],
    };
  });
}

// ─── Preços (espelho de src/lib/ai/precos.ts — fonte da verdade lá) ──────────
const EMBEDDING_USD_POR_TOKEN: Record<string, number> = {
  "text-embedding-3-small": 0.02 / 1_000_000,
  "text-embedding-3-large": 0.13 / 1_000_000,
};
const EMBEDDING_PADRAO = "text-embedding-3-small";

export function custoEmbedding(tokens: number, modelo = EMBEDDING_PADRAO): number {
  const taxa = EMBEDDING_USD_POR_TOKEN[modelo] ?? EMBEDDING_USD_POR_TOKEN[EMBEDDING_PADRAO];
  return Math.max(0, tokens) * taxa;
}

const ELEVENLABS_USD_POR_CREDITO = 22 / 100_000;

function creditosPorCaractere(modelId?: string | null): number {
  const m = (modelId ?? "").toLowerCase();
  if (m.includes("flash") || m.includes("turbo")) return 0.5;
  return 1;
}

export function custoElevenlabs(caracteres: number, modelId?: string | null): number {
  return Math.max(0, caracteres) * creditosPorCaractere(modelId) * ELEVENLABS_USD_POR_CREDITO;
}

const SCRIBE_USD_POR_SEGUNDO = 0.22 / 3600;
export function custoElevenlabsStt(segundos: number): number {
  return Math.max(0, segundos) * SCRIBE_USD_POR_SEGUNDO;
}

const DEEPGRAM_USD_POR_SEGUNDO = 0.0043 / 60;
export function custoDeepgram(segundos: number): number {
  return Math.max(0, segundos) * DEEPGRAM_USD_POR_SEGUNDO;
}

const LLM_FALLBACK_USD_1M: Array<{ chave: string; entrada: number; saida: number }> = [
  { chave: "claude-sonnet", entrada: 3, saida: 15 },
  { chave: "claude-haiku", entrada: 0.8, saida: 4 },
  { chave: "claude-opus", entrada: 15, saida: 75 },
  { chave: "gpt-4o-mini", entrada: 0.15, saida: 0.6 },
  { chave: "gpt-4o", entrada: 2.5, saida: 10 },
];

export function custoLLMFallback(
  modelo: string | undefined,
  tokensEntrada: number,
  tokensSaida: number
): number {
  if (!modelo) return 0;
  const m = modelo.toLowerCase();
  const p = LLM_FALLBACK_USD_1M.find((x) => m.includes(x.chave));
  if (!p) return 0;
  return (
    (Math.max(0, tokensEntrada) * p.entrada + Math.max(0, tokensSaida) * p.saida) / 1_000_000
  );
}

// ─── Resolução tolerante de aba por nome (src/features/abas/resolver.ts) ─────
/** Minúsculas, sem acentos, só alfanumérico ("Red Launch" → "redlaunch"). */
export function normalizarNomeAba(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]/g, "");
}

/** Distância de Levenshtein (edições) entre duas strings. */
function levenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  let cur = new Array<number>(n + 1);
  for (let i = 1; i <= m; i++) {
    cur[0] = i;
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    [prev, cur] = [cur, prev];
  }
  return prev[n];
}

/**
 * Resolve a aba mais provável para um nome falado/digitado. Ordem:
 *   1) igualdade normalizada; 2) um contém o outro (guardado por tamanho);
 *   3) menor distância de edição dentro de um limite proporcional.
 */
export function resolverAbaPorNome<T extends { nome: string }>(
  nome: string,
  abas: T[]
): T | null {
  const alvo = normalizarNomeAba(nome);
  if (!alvo || abas.length === 0) return null;

  const norm = abas.map((a) => ({ a, n: normalizarNomeAba(a.nome) }));

  const exato = norm.find((x) => x.n === alvo);
  if (exato) return exato.a;

  if (alvo.length >= 3) {
    const contidos = norm
      .filter((x) => x.n.length >= 3 && (x.n.includes(alvo) || alvo.includes(x.n)))
      .sort((p, q) => Math.abs(p.n.length - alvo.length) - Math.abs(q.n.length - alvo.length));
    if (contidos.length) return contidos[0].a;
  }

  let melhor: { a: T; n: string } | null = null;
  let melhorD = Infinity;
  for (const x of norm) {
    const d = levenshtein(alvo, x.n);
    if (d < melhorD) {
      melhorD = d;
      melhor = x;
    }
  }
  const limite = Math.max(2, Math.floor(alvo.length * 0.34));
  return melhor && melhorD <= limite ? melhor.a : null;
}

// ─── Agendamento determinístico (src/features/agenda/agendar-core.ts) ────────
/** Modelo peso→horas do rollup (src/features/issues/rollup.ts). */
const PESO_HORAS: Record<number, number> = { 1: 0.5, 2: 1, 3: 2, 4: 4, 5: 8 };
export function horasBasePorPeso(peso: number): number {
  return PESO_HORAS[peso] ?? 2;
}

export interface BlocoNormalizado {
  dia: string;
  hora: number;
  duracao_horas: number;
}

export function normalizarBloco(
  raw: { dia?: unknown; hora?: unknown; duracao_horas?: unknown } | null | undefined,
  pesoFallback: number
): BlocoNormalizado | null {
  if (!raw || typeof raw !== "object") return null;
  const dia = typeof raw.dia === "string" ? raw.dia.trim() : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dia)) return null;
  const horaNum = Number(raw.hora);
  if (!Number.isFinite(horaNum)) return null;
  const hora = Math.min(23, Math.max(0, Math.round(horaNum)));
  const durNum = Number(raw.duracao_horas);
  const duracao_horas =
    Number.isFinite(durNum) && durNum > 0 ? durNum : horasBasePorPeso(pesoFallback);
  return { dia, hora, duracao_horas };
}

export type RecorrenciaFrequencia = "diaria" | "semanal" | "mensal" | "anual";
const FREQUENCIAS: RecorrenciaFrequencia[] = ["diaria", "semanal", "mensal", "anual"];
const DIAS_SEMANA_EXT = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"];
const MESES_EXT = [
  "janeiro", "fevereiro", "março", "abril", "maio", "junho",
  "julho", "agosto", "setembro", "outubro", "novembro", "dezembro",
];

export interface RecorrenciaParams {
  p_titulo: string;
  p_aba_contexto: string;
  p_frequencia: RecorrenciaFrequencia;
  p_descricao: string | null;
  p_intervalo: number;
  p_dia_do_mes: number | null;
  p_dia_da_semana: number | null;
  p_mes_do_ano: number | null;
  p_agenda_hora: number | null;
  p_agenda_duracao_horas: number | null;
  p_a_partir_de: string | null;
}

function inteiroNoIntervalo(v: unknown, lo: number, hi: number): number | null {
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.min(hi, Math.max(lo, Math.round(n)));
}

export function montarParamsRecorrencia(
  args: Record<string, unknown>,
  abaCtx: string
): { params: RecorrenciaParams } | { erro: string } {
  const titulo = typeof args.titulo === "string" ? args.titulo.trim() : "";
  if (titulo.length < 2) return { erro: "Título da recorrência ausente." };
  const freq = typeof args.frequencia === "string" ? args.frequencia.trim().toLowerCase() : "";
  if (!FREQUENCIAS.includes(freq as RecorrenciaFrequencia)) {
    return { erro: "Frequência inválida (use diaria/semanal/mensal/anual)." };
  }
  const durNum = Number(args.agenda_duracao_horas);
  const inicio =
    typeof args.a_partir_de === "string" && /^\d{4}-\d{2}-\d{2}$/.test(args.a_partir_de.trim())
      ? args.a_partir_de.trim()
      : null;
  const ivNum = Number(args.intervalo);
  return {
    params: {
      p_titulo: titulo,
      p_aba_contexto: abaCtx,
      p_frequencia: freq as RecorrenciaFrequencia,
      p_descricao:
        typeof args.descricao === "string" && args.descricao.trim() ? args.descricao.trim() : null,
      p_intervalo: Number.isFinite(ivNum) && ivNum >= 1 ? Math.round(ivNum) : 1,
      p_dia_do_mes: inteiroNoIntervalo(args.dia_do_mes, 1, 31),
      p_dia_da_semana: inteiroNoIntervalo(args.dia_da_semana, 0, 6),
      p_mes_do_ano: inteiroNoIntervalo(args.mes_do_ano, 1, 12),
      p_agenda_hora: inteiroNoIntervalo(args.agenda_hora, 0, 23),
      p_agenda_duracao_horas: Number.isFinite(durNum) && durNum > 0 ? durNum : null,
      p_a_partir_de: inicio,
    },
  };
}

export function descreverRecorrencia(r: {
  frequencia: string;
  intervalo?: number | null;
  dia_do_mes?: number | null;
  dia_da_semana?: number | null;
  mes_do_ano?: number | null;
  agenda_hora?: number | null;
}): string {
  const iv = Math.max(1, Math.round(Number(r.intervalo) || 1));
  let base: string;
  switch (r.frequencia) {
    case "diaria":
      base = iv === 1 ? "todo dia" : `a cada ${iv} dias`;
      break;
    case "semanal": {
      const dw = r.dia_da_semana;
      const nome = dw != null ? DIAS_SEMANA_EXT[dw] : null;
      const artigo = dw === 0 || dw === 6 ? "todo" : "toda"; // domingo/sábado = masc.
      if (iv === 1) base = nome ? `${artigo} ${nome}` : "toda semana";
      else base = nome ? `a cada ${iv} semanas, ${nome}` : `a cada ${iv} semanas`;
      break;
    }
    case "mensal": {
      const d = r.dia_do_mes;
      if (iv === 1) base = d != null ? `todo dia ${d}` : "todo mês";
      else base = d != null ? `a cada ${iv} meses, no dia ${d}` : `a cada ${iv} meses`;
      break;
    }
    case "anual": {
      const d = r.dia_do_mes;
      const m = r.mes_do_ano;
      const dataStr = d != null && m != null ? `dia ${d} de ${MESES_EXT[m - 1]}` : d != null ? `dia ${d}` : "";
      if (iv === 1) base = dataStr ? `todo ${dataStr}` : "todo ano";
      else base = dataStr ? `a cada ${iv} anos, em ${dataStr}` : `a cada ${iv} anos`;
      break;
    }
    default:
      base = "recorrente";
  }
  if (r.agenda_hora != null) base += ` às ${r.agenda_hora}h`;
  return base;
}

/** Fala natural do alvo agendado: "dia 08/07 às 16h". */
export function falarDiaHora(dia: string, hora: number): string {
  const [, m, d] = dia.split("-");
  return `dia ${d}/${m} às ${hora}h`;
}

// ─── Timezone do Comandante ──────────────────────────────────────────────────
export const TZ_PADRAO = "America/Sao_Paulo";

/**
 * "Meia-noite de hoje" NO FUSO do Comandante, como um Date de componentes locais
 * do servidor — serve para a aritmética de dias (setDate etc.) do extrator.
 */
export function dataLocal(tz: string): Date {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const [y, m, d] = fmt.format(new Date()).split("-").map(Number);
  return new Date(y, m - 1, d);
}

/** Dia de hoje 'YYYY-MM-DD' no fuso do Comandante. */
export function diaLocalHoje(tz: string): string {
  return diaISOLocal(dataLocal(tz));
}

function diaISOLocal(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export interface AgendamentoExtraido {
  dia?: string;
  duracao_horas?: number;
}

/**
 * REDE DE SEGURANÇA determinística: extrai DIA e DURAÇÃO da fala do Comandante
 * (pt-BR). Idêntica à do app; `hoje` DEVE vir de dataLocal(tz).
 */
export function extrairAgendamento(texto: string, hoje: Date): AgendamentoExtraido {
  const t = ` ${(texto || "").toLowerCase()} `;
  const out: AgendamentoExtraido = {};

  // ── Duração: EXIGE um marcador de duração antes do número, para não confundir
  //    com a HORA ("às 8 horas" não é duração; "durar 3 horas" é). ──
  const dur = t.match(
    /(?:dur\w*|durante|lev\w*|\bpor\b|gast\w*|tom\w*)\s+(?:umas?\s+|cerca\s+de\s+|aprox\w*\s+|em\s+torno\s+de\s+)?(\d+(?:[.,]\d+)?|uma|meia)\s*(?:h\b|horas?\b|hrs?\b)(\s+e\s+meia)?/
  );
  if (dur) {
    let v = dur[1] === "uma" ? 1 : dur[1] === "meia" ? 0.5 : parseFloat(dur[1].replace(",", "."));
    if (dur[2]) v += 0.5;
    if (v > 0 && v <= 24) out.duracao_horas = v;
  } else if (/\bmeia\s+hora\b/.test(t)) {
    out.duracao_horas = 0.5;
  }

  // ── Dia: relativos, "dia N" e dias da semana ──
  if (/depois\s+de\s+amanh[ãa]/.test(t)) {
    const d = new Date(hoje); d.setDate(d.getDate() + 2); out.dia = diaISOLocal(d);
  } else if (/\bamanh[ãa]/.test(t)) {
    const d = new Date(hoje); d.setDate(d.getDate() + 1); out.dia = diaISOLocal(d);
  } else if (/\bhoje\b/.test(t)) {
    out.dia = diaISOLocal(hoje);
  } else {
    const dm = t.match(/\bdia\s+(\d{1,2})\b/);
    if (dm) {
      const dnum = parseInt(dm[1], 10);
      if (dnum >= 1 && dnum <= 31) {
        const base = new Date(hoje.getFullYear(), hoje.getMonth(), hoje.getDate());
        let d = new Date(hoje.getFullYear(), hoje.getMonth(), dnum);
        if (d < base) d = new Date(hoje.getFullYear(), hoje.getMonth() + 1, dnum); // já passou → mês que vem
        out.dia = diaISOLocal(d);
      }
    } else {
      const dows: Record<string, number> = {
        domingo: 0, segunda: 1, "terça": 2, terca: 2, quarta: 3,
        quinta: 4, sexta: 5, "sábado": 6, sabado: 6,
      };
      for (const w of Object.keys(dows)) {
        if (new RegExp(`\\b${w}(?:\\s*-?\\s*feira)?\\b`).test(t)) {
          const d = new Date(hoje);
          let delta = (dows[w] - d.getDay() + 7) % 7;
          if (delta === 0) delta = 7; // próxima ocorrência (não hoje)
          d.setDate(d.getDate() + delta);
          out.dia = diaISOLocal(d);
          break;
        }
      }
    }
  }

  return out;
}

// ─── Limpeza do texto para a VOZ (src/lib/ai/agente-client.ts) ───────────────
/**
 * Limpa o texto para a VOZ: remove markdown, marcadores de lista e emojis para a
 * ElevenLabs não vocalizar "asterisco" nem ruído. A TELA continua recebendo o
 * `reply` original (com formatação); só o áudio usa esta versão enxuta.
 */
export function limparParaFala(texto: string): string {
  return texto
    .replace(/\.{3,}/g, "…") // "..." → "…" ANTES do colapso de pontos (pausa/hesitação no TTS)
    .replace(/\*\*([^*]+)\*\*/g, "$1") // **negrito** → negrito
    .replace(/`([^`]+)`/g, "$1") // `código`
    .replace(/^\s{0,3}#{1,6}\s+/gm, "") // títulos
    .replace(/^\s*[-*•]\s+/gm, "") // marcadores de lista
    .replace(/[*_#>`]/g, "") // marcadores soltos
    .replace(/\p{Extended_Pictographic}[️‍]*/gu, "") // emojis (+ VS16/ZWJ)
    .replace(/\s*[·•|]\s*/g, ", ") // separadores de item → pausa
    .replace(/[ \t]{2,}/g, " ")
    .replace(/([.,;:!?])\s*\n+\s*/g, "$1 ") // quebra após pontuação → só espaço
    .replace(/\s*\n+\s*/g, ". ") // demais quebras → pausa
    .replace(/\.(\s*\.)+/g, ".") // colapsa pontuação duplicada
    .replace(/\s+([.,;:!?])/g, "$1")
    .trim();
}

/**
 * Prepara o texto para a fala conforme o modo de voz. No Eleven v3 as AUDIO TAGS
 * permanecem; fora do v3 (Flash) são removidas antes de limpar o resto.
 */
export function paraFala(texto: string, keepAudioTags: boolean): string {
  const base = keepAudioTags ? texto : texto.replace(/\s*\[[^\]\n]{1,40}\]\s*/g, " ");
  return limparParaFala(base);
}

// ─── Roteamento de modelo por complexidade (src/lib/ai/agente-client.ts) ─────
// Sinais (na fala do Comandante) de que o turno pede raciocínio pesado → Sonnet.
// Sob dúvida, fica no Haiku: só sobe pro Sonnet com gatilho claro (custo primeiro).
const GATILHOS_COMPLEXO = [
  "briefing",
  "prioriz", // "prioriza meu dia", "prioridade"
  "planej", // "planeja a semana", "planejar o dia"
  "organiz", // "organiza meu dia"
  "divid", // "divide essa issue"
  "quebr", // "quebra em tarefas menores"
  "subtarefa",
  "sub-tarefa",
  "sub-issue",
  "sub issue",
  "calibr", // "calibra a estimativa"
];

/** Escolhe o modelo do turno pela fala: Sonnet nos casos complexos, Haiku no resto. */
export function escolherModelo(texto: string, modelVoz: string, modelComplexo: string): string {
  const t = texto.toLowerCase();
  return GATILHOS_COMPLEXO.some((g) => t.includes(g)) ? modelComplexo : modelVoz;
}

// ─── Encerramento por voz (src/features/agente/use-agente.ts) ────────────────
/** Frases (transcritas, normalizadas) que indicam intenção clara de ENCERRAR. */
const PADROES_ENCERRAR: RegExp[] = [
  /\bencerr\w+/,
  /\bfinaliz\w+/,
  /\btchau\b/,
  /\bate (logo|mais|amanha|a proxima)\b/,
  /\bpode (parar|encerrar)\b/,
  /\bpara de (ouvir|escutar)\b/,
  /\b(parar?|encerrar|fechar) (a )?conversa\b/,
  /\bja pode (parar|ir|encerrar)\b/,
  /\bchega por (hoje|agora)\b/,
  /\bobrigad[oa][^.!?]{0,18}(so isso|era so|e so isso)\b/,
];

export function ehPedidoDeEncerrar(texto?: string): boolean {
  if (!texto) return false;
  const t = texto
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "") // remove acentos
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!t) return false;
  return PADROES_ENCERRAR.some((re) => re.test(t));
}

// ─── Base64 ──────────────────────────────────────────────────────────────────
export function base64ParaBytes(b64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function bytesParaBase64(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}
