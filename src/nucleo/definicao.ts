// ─────────────────────────────────────────────────────────────────────────────
// Contrato da DEFINIÇÃO de um bot na Lyra.
//
// A definição é DADO (JSON) que referencia BLOCOS (código versionado). Ela nunca
// contém lógica — só diz QUAIS blocos usar e com quais parâmetros. É o coração do
// modelo "anti-n8n": melhorou o bloco → deploy → todos os bots que o referenciam
// melhoram juntos, sem cópia. Ver docs/LYRA-PLANO.md (§1, §6.1).
//
// Duas facetas:
//   • RUNTIME  → os campos que a engine EXECUTA (entrada.stt, cerebro, saida.tts).
//                Hoje só o formato do secretário roda de fato.
//   • DISPLAY  → o `pipeline` (lista de nós) que o VIEWER desenha. Qualquer bot,
//                mesmo os cujos blocos ainda não têm runtime (chatbots, Fase 3),
//                pode ser criado a partir de um molde e visualizado.
// ─────────────────────────────────────────────────────────────────────────────

export type ProvedorStt = "deepgram" | "elevenlabs";

/** Um nó do pipeline, para DESENHAR no viewer (não é o que a engine executa). */
export interface NoPipeline {
  /** Grupo visual: Canal, Entrada, Cérebro, Saída. */
  etapa: "Canal" | "Entrada" | "Cérebro" | "Saída";
  /** Bloco referenciado, ex.: "whatsapp-cloud@1". */
  bloco: string;
  /** Parâmetros exibidos (rótulo → valor). */
  params?: Record<string, string | number | boolean>;
  /** Se o nó puxa um catálogo de tools (ex.: "tools-gestao"). */
  catalogoTools?: string;
  /** "ativo" (roda hoje) ou "fase-3" (bloco ainda não implementado na engine). */
  status?: "ativo" | "fase-3";
}

export interface DefinicaoBot {
  id: string;
  nome: string;
  descricao?: string;
  /** Ícone (emoji) para a galeria. */
  icone?: string;
  /** Ativo/inativo (como o toggle "Active" do n8n). Inativo recusa turnos.
   *  Default: true (ausente = ativo). */
  ativo?: boolean;
  /** Molde de origem, quando criado a partir de um template. */
  origemTemplate?: string;
  fonteDados: {
    supabase: string;
    auth: "jwt-usuario" | "service-role";
  };
  // ── Campos de RUNTIME (o secretário usa; chatbots preenchem na Fase 3) ──
  entrada?: { stt?: { provedorPadrao: ProvedorStt } };
  cerebro?: {
    bloco: string;
    modelos?: { rapido: string; pensante: string };
    catalogoTools?: string;
    maxToolTurns?: number;
    temperatura?: number;
    maxTokens?: number;
  };
  saida?: { tts?: { provedor: string } };
  /** IDs de FLUXOS PADRÃO compartilhados que este funcionário referencia
   *  (ex.: "recebimento-whatsapp-oficial"). Editar o fluxo padrão propaga para
   *  todos os funcionários que o referenciam — o oposto de copiar. */
  fluxos?: string[];
  // ── Campo de DISPLAY (o viewer desenha isto) ──
  pipeline?: NoPipeline[];
}

/**
 * Valida o MÍNIMO para carregar/exibir um bot. Os requisitos de RUNTIME
 * (stt, modelos) são checados na hora do turno — assim qualquer molde é
 * visualizável, mesmo antes de seus blocos existirem na engine.
 */
export function validarDefinicao(d: unknown): DefinicaoBot {
  const def = d as Partial<DefinicaoBot>;
  const falta: string[] = [];
  if (!def || typeof def !== "object") throw new Error("Definição não é um objeto.");
  if (!def.id) falta.push("id");
  if (!def.nome) falta.push("nome");
  if (!def.fonteDados?.supabase) falta.push("fonteDados.supabase");
  if (falta.length) throw new Error(`Definição inválida — faltam campos: ${falta.join(", ")}.`);
  return def as DefinicaoBot;
}

/**
 * O bot pode EXECUTAR um turno hoje? (tem o formato do secretário completo).
 * Bots de molde de chatbot são visualizáveis mas ainda não executáveis.
 */
export function podeExecutar(def: DefinicaoBot): boolean {
  return !!(
    def.entrada?.stt?.provedorPadrao &&
    def.cerebro?.modelos?.rapido &&
    def.cerebro?.modelos?.pensante
  );
}

/** Preenche defaults suaves do cérebro para o runtime (só onde aplicável). */
export function comDefaultsRuntime(def: DefinicaoBot): DefinicaoBot {
  if (def.cerebro) {
    def.cerebro.maxToolTurns ??= 4;
    def.cerebro.temperatura ??= 0.3;
    def.cerebro.maxTokens ??= 2048;
    def.cerebro.catalogoTools ??= "tools-gestao";
  }
  return def;
}
