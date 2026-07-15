// ─────────────────────────────────────────────────────────────────────────────
// Tipos compartilhados do turno do Funcionário Digital (porta Deno).
// Espelham `src/lib/ai/openrouter.ts` — mantenha em sincronia.
// ─────────────────────────────────────────────────────────────────────────────

export type ChatRole = "system" | "user" | "assistant" | "tool";

export interface ChatMessage {
  role: ChatRole;
  content: string;
  name?: string;
  tool_call_id?: string;
  tool_calls?: ToolCall[];
}

export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface ToolSchema {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export interface OpenRouterChatResponse {
  id?: string;
  model?: string;
  choices: Array<{
    finish_reason: string;
    message: ChatMessage;
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    /** Custo REAL em US$ desta geração — presente porque pedimos usage.include. */
    cost?: number;
    cost_details?: unknown;
  };
}

/** Mensagem "de fio" (wire): igual à ChatMessage, mas o content pode virar partes
 *  cacheáveis (prompt caching Anthropic via OpenRouter). */
export interface ParteTextoCacheavel {
  type: "text";
  text: string;
  cache_control?: { type: "ephemeral" };
}
export type MensagemWire = Omit<ChatMessage, "content"> & {
  content: string | ParteTextoCacheavel[];
};

// Cliente Supabase "solto" (sem os tipos gerados do projeto — a Edge Function
// não importa src/lib/supabase/types). O RLS do JWT garante o escopo.
// deno-lint-ignore no-explicit-any
export type Supa = any;
