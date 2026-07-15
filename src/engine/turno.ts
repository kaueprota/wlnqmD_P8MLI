// ─────────────────────────────────────────────────────────────────────────────
// Orquestração do TURNO — porta Node da Edge `agente-turno` (index.ts), agora
// parametrizada por uma DefinicaoBot em vez de env fixas.
//
// Pipeline: STT (Deepgram nova-3, reserva Scribe) → contexto dinâmico do turno →
// loop de tools (OpenRouter, prompt caching, short-circuit por speech_override) →
// TTS (ElevenLabs, oralização no v3). Regra de ouro intacta: a IA nunca calcula
// número — as tools chamam RPCs SQL determinísticas e o LLM só redige.
//
// Divergências INTENCIONAIS mantidas da Edge: "hoje" sai do fuso do usuário (tz);
// falha de TTS não derruba o turno (`vozErro`); o ledger é best-effort e é
// esvaziado (flush) pelo servidor DEPOIS de responder (no Node o processo vive,
// então dispensa o EdgeRuntime.waitUntil — ver server.ts).
// ─────────────────────────────────────────────────────────────────────────────
import type { ChatMessage } from "../agente/tipos.ts";
import { SYSTEM_PROMPT_AGENTE } from "../agente/prompt.ts";
import { TOOLS, type ToolName } from "../agente/tools-catalogo.ts";
import { runTool } from "../agente/runner.ts";
import { chatCompletion, sintetizarFala, transcribeAudio } from "../agente/provedores.ts";
import {
  TZ_PADRAO,
  base64ParaBytes,
  diaLocalHoje,
  ehPedidoDeEncerrar,
  escolherModelo,
} from "../agente/nucleo.ts";
import type { DefinicaoBot, ProvedorStt } from "../nucleo/definicao.ts";

export interface TurnoBody {
  text?: string;
  audioBase64?: string;
  mimeType?: string;
  history?: ChatMessage[];
  withSpeech?: boolean;
  voiceId?: string | null;
  modelId?: string | null;
  sttProvider?: ProvedorStt;
  audioPessoa?: 1 | 2 | 3;
  audioNome?: string;
  tz?: string;
}

export interface RespostaTurno {
  reply: string;
  transcript: string;
  toolCalls: Array<{ name: ToolName; args: Record<string, unknown>; result: unknown }>;
  history: ChatMessage[];
  audioBase64?: string;
  audioMime?: string;
  vozErro?: string;
  encerrar: boolean;
  sttMs?: number;
}

/** Modelos do turno: da definição, com override de env para a oralização. */
function modelosDoAgente(def: DefinicaoBot) {
  const voz = def.cerebro.modelos.rapido;
  const complexo = def.cerebro.modelos.pensante;
  const oralize = process.env.OPENROUTER_MODEL_ORALIZE || voz;
  return { voz, complexo, oralize };
}

/**
 * Processa um turno completo. Recebe o cliente Supabase já autenticado (RLS pelo
 * JWT do usuário) e o userId. Devolve o objeto de resposta (o servidor serializa
 * e depois esvazia a fila do ledger).
 */
export async function processarTurno(
  def: DefinicaoBot,
  supa: any,
  userId: string,
  body: TurnoBody
): Promise<RespostaTurno> {
  const tz = typeof body.tz === "string" && body.tz.trim() ? body.tz.trim() : TZ_PADRAO;
  const withSpeech = body.withSpeech !== false;

  // ── 1) Voz → texto (STT) ────────────────────────────────────────────────
  let userText = (body.text ?? "").trim();
  let sttMs = 0;
  if (!userText && body.audioBase64) {
    const t0 = performance.now();
    const bytes = base64ParaBytes(body.audioBase64);
    const { text } = await transcribeAudio(supa, bytes, {
      language: "pt",
      mimeType: body.mimeType || "audio/webm",
      provedor: body.sttProvider ?? def.entrada.stt.provedorPadrao,
    });
    userText = text.trim();
    sttMs = Math.round(performance.now() - t0);
  }
  if (!userText) {
    const err = new Error(
      "Nada para o Agente processar: forneça `text` ou `audio` com fala."
    ) as Error & { codigo?: string; status?: number };
    err.codigo = "transcricao_vazia";
    err.status = 400;
    throw err;
  }

  // ── 2) Contexto dinâmico do turno (pré-carrega o que evitaria tools) ────
  const [abasRes, focoRes, mediasRes, perfilRes] = await Promise.all([
    supa.from("abas").select("*").order("ordem", { ascending: true }).order("nome", { ascending: true }),
    supa.rpc("pomodoro_ativo"),
    Promise.all(
      [1, 2, 3, 4, 5].map((p) =>
        supa.rpc("media_logs_por_peso", { p_peso: p }).then(
          (r: { data: unknown }) => Number(r.data ?? 0),
          () => 0
        )
      )
    ),
    supa.from("perfil_assistente").select("voz_id").maybeSingle(),
  ]);
  const abas: Array<{ nome: string; descricao?: string | null }> = abasRes.data ?? [];
  const foco = focoRes.error ? null : focoRes.data?.[0] ?? null;
  const medias: number[] = mediasRes;
  const vozPerfil: string | null = perfilRes.data?.voz_id ?? null;

  const abasDesc = abas
    .map((a) => (a.descricao?.trim() ? `${a.nome} — ${a.descricao.trim()}` : a.nome))
    .join("; ");
  const mediasStr = [1, 2, 3, 4, 5]
    .map((p, i) => `P${p}=${medias[i] > 0 ? Math.round(medias[i]) : "–"}`)
    .join(", ");
  const hojeStr = diaLocalHoje(tz);
  const diaSemana = new Intl.DateTimeFormat("pt-BR", { weekday: "long", timeZone: tz }).format(
    new Date()
  );

  const voiceId = body.voiceId ?? vozPerfil;
  const modelId = body.modelId ?? null;
  const keepTags = (modelId ?? "").includes("v3");

  const audioPessoa = body.audioPessoa === 1 || body.audioPessoa === 2 ? body.audioPessoa : 3;
  const nomeRemetente = (body.audioNome ?? "").trim();
  const prefAudio =
    audioPessoa === 1
      ? "ÁUDIO do WhatsApp: escreva a mensagem em 1ª PESSOA, como o próprio Comandante falando (ex.: 'Tô chegando')."
      : audioPessoa === 2
        ? "ÁUDIO do WhatsApp: escreva em 2ª PESSOA — você (assistente) falando direto com o destinatário (ex.: 'Oi! Tô te avisando que ele já tá indo')."
        : `ÁUDIO do WhatsApp: escreva em 3ª PESSOA, entregando o recado${nomeRemetente ? ` e citando o remetente como "${nomeRemetente}"` : ""} (ex.: 'Oi! ${nomeRemetente || "Ele"} pediu pra te avisar que tá chegando').`;

  const contexto = [
    `Data de hoje: ${hojeStr} (${diaSemana}).`,
    abas.length
      ? `Abas existentes do Comandante (nome — descrição): ${abasDesc}. Use as descrições para sugerir a aba mais adequada se ele não disser qual é.`
      : "O Comandante ainda não criou abas.",
    foco
      ? "Estado de Foco: EM FOCO (Modo Foco ativo) — ao criar issue, ela vai automaticamente para o estacionamento."
      : "Estado de Foco: fora de Foco.",
    `Médias históricas por dificuldade (minutos): ${mediasStr} ("–" = sem histórico).`,
    keepTags
      ? "Modo de voz EXPRESSIVO (v3): escreva a resposta normal e clara. A fala é naturalizada e ganha expressividade (pausas, ênfases) automaticamente depois — NÃO coloque colchetes/tags no texto você mesmo."
      : "Modo de voz RÁPIDO: texto direto, sem colchetes/tags.",
    prefAudio,
  ].join(" ");

  // Roteamento de custo: rápido por padrão; pensante só quando a fala pede
  // raciocínio pesado. Um modelo por comando (mantém o cache estável no loop).
  const { voz, complexo, oralize } = modelosDoAgente(def);
  const modeloDoTurno = escolherModelo(userText, voz, complexo);

  // ── 3) Loop de raciocínio com tools ─────────────────────────────────────
  const messages: ChatMessage[] = [
    { role: "system", content: SYSTEM_PROMPT_AGENTE },
    { role: "system", content: contexto },
    ...(body.history ?? []),
    { role: "user", content: userText },
  ];

  const executedTools: RespostaTurno["toolCalls"] = [];
  let speechOverride: string | undefined;
  let reply: string | null = null;

  for (let turn = 0; turn < def.cerebro.maxToolTurns; turn++) {
    const res = await chatCompletion(supa, {
      messages,
      tools: TOOLS,
      tool_choice: "auto",
      temperature: def.cerebro.temperatura,
      model: modeloDoTurno,
      max_tokens: def.cerebro.maxTokens,
      funcao: "agente_chat",
    });

    const choice = res.choices?.[0];
    if (!choice) throw new Error("OpenRouter não retornou resposta.");
    const assistantMsg = choice.message;
    messages.push(assistantMsg);

    const calls = assistantMsg.tool_calls ?? [];
    if (calls.length === 0) {
      reply = (speechOverride ?? assistantMsg.content ?? "").trim();
      break;
    }

    for (const call of calls) {
      const name = call.function.name as ToolName;
      let args: Record<string, unknown> = {};
      try {
        args = call.function.arguments ? JSON.parse(call.function.arguments) : {};
      } catch {
        args = {};
      }
      try {
        const result = await runTool(supa, name, args, { userId, transcript: userText, tz });
        if (result.speech_override) speechOverride = result.speech_override;
        executedTools.push({ name, args, result: result.result });
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          name,
          content: JSON.stringify(result.result),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Falha desconhecida";
        executedTools.push({ name, args, result: { error: msg } });
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          name,
          content: JSON.stringify({ error: msg }),
        });
      }
    }

    // Tool com resposta PRONTA (ex.: criar_issue) encerra o turno sem outra ida
    // ao LLM — corte grande de latência no comando mais comum.
    if (speechOverride) {
      reply = speechOverride.trim();
      break;
    }
  }

  if (reply === null) {
    reply =
      speechOverride ??
      "Comandante, alinhei as ferramentas mas preciso de mais um instante para fechar este ciclo. Decole no próximo comando.";
  }

  // ── 4) Voz (oralização no v3 + ElevenLabs) ──────────────────────────────
  let audioBase64: string | undefined;
  let audioMime: string | undefined;
  let vozErro: string | undefined;
  if (withSpeech && reply) {
    try {
      const fala = await sintetizarFala(supa, reply, {
        keepTags,
        voiceId,
        modelId,
        modeloOralize: oralize,
      });
      audioBase64 = fala.audioBase64;
      audioMime = fala.mimeType;
    } catch (e) {
      vozErro = e instanceof Error ? e.message : String(e);
      console.error("[turno] falha na síntese (ElevenLabs):", e);
    }
  }

  // ── 5) Resposta ─────────────────────────────────────────────────────────
  const history = messages.filter((m) => m.role !== "system");
  return {
    reply,
    transcript: userText,
    toolCalls: executedTools,
    history,
    audioBase64,
    audioMime,
    ...(vozErro ? { vozErro } : {}),
    encerrar: ehPedidoDeEncerrar(userText),
    ...(sttMs ? { sttMs } : {}),
  };
}
