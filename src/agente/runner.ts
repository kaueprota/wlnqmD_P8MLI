// ─────────────────────────────────────────────────────────────────────────────
// Executor das ferramentas (function calling) do Funcionário Digital — porta
// Deno de `src/lib/ai/runner-client.ts` no SABOR CELULAR:
//   • tools de dados (issues/agenda/listas/capacidade) rodam AQUI, sob o RLS do
//     JWT do Comandante (mesmas RPCs do app);
//   • tools de AÇÃO NO PC (abrir_programa, resolver_issue_no_claude,
//     enviar_whatsapp) vão pela PONTE (pc_heartbeat + comandos_pc) — o app
//     desktop executa, como já acontece quando se fala do navegador do celular;
//   • agendamentos espelham no Google Calendar (Edge `gcal-sync`, best-effort).
// Regra de ouro intacta: nenhum número é calculado aqui — só RPCs SQL.
// ─────────────────────────────────────────────────────────────────────────────
import type { Supa } from "./tipos.ts";
import type { ToolName } from "./tools-catalogo.ts";
import {
  dataLocal,
  diaLocalHoje,
  descreverRecorrencia,
  extrairAgendamento,
  falarDiaHora,
  montarParamsRecorrencia,
  normalizarBloco,
  resolverAbaPorNome,
} from "./nucleo.ts";
import { gerarEmbedding } from "./provedores.ts";

const COPY_PROTECAO_POMODORO =
  "Comandante, você está em Modo Foco. Registrei essa ideia no estacionamento para avaliarmos no intervalo.";

export interface ToolContext {
  /** ID do usuário autenticado — auditoria; o cliente Supabase já aplica RLS via JWT. */
  userId: string;
  /** Transcrição da fala do Comandante neste turno (rede de segurança de agendamento). */
  transcript?: string;
  /** Fuso do Comandante (ex.: 'America/Sao_Paulo') — datas "hoje" saem dele. */
  tz: string;
}

export interface ToolResult {
  name: ToolName;
  result: unknown;
  /** Quando preenchido, o agente DEVE usar este texto como resposta (override). */
  speech_override?: string;
}

// ─── Classificação semântica de aba (src/features/abas/classificar.ts) ───────
function norm(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .trim();
}

/** Peso do sinal léxico: nome da aba citado no problema é quase decisivo. */
const BOOST_NOME = 0.9;
/** Confiança mínima para o agente ADOTAR a aba deduzida sem perguntar. */
const LIMIAR_ABA_CONFIANTE = 0.35;

interface AbaSugerida {
  aba: string;
  score: number;
}

async function sugerirAbas(
  supa: Supa,
  titulo: string,
  descricao: string | null | undefined,
  limite = 3
): Promise<AbaSugerida[]> {
  const texto = [titulo, descricao].filter(Boolean).join(". ").trim();
  if (!texto) return [];

  // Melhor sinal por aba (fica com o MAIOR score entre vetor e léxico).
  const scores = new Map<string, number>();
  const bump = (aba: string | null | undefined, s: number) => {
    const nome = (aba ?? "").trim();
    if (!nome || s <= 0) return;
    scores.set(nome, Math.max(scores.get(nome) ?? 0, s));
  };

  // ── Sinal 1: VETORIAL (docs + precedentes) ─────────────────────────────────
  const emb = await gerarEmbedding(supa, texto, "classificar_aba");
  if (emb) {
    const vetor = `[${emb.join(",")}]`;
    const [docs, precs] = await Promise.all([
      supa.rpc("match_documentos", { p_query_embedding: vetor, p_limite: 8 }),
      supa.rpc("match_precedentes", { p_query_embedding: vetor, p_limite: 5 }),
    ]);
    if (!docs.error) {
      for (const r of docs.data ?? []) bump(r.aba, 1 - Number(r.distancia));
    }
    if (!precs.error) {
      for (const r of precs.data ?? []) bump(r.aba_contexto, 1 - Number(r.distancia));
    }
  }

  // ── Sinal 2: LÉXICO (nome da aba citado no problema) ───────────────────────
  const alvo = norm(texto);
  const { data: abasRows } = await supa.from("abas").select("nome");
  for (const a of abasRows ?? []) {
    const nome = norm(a.nome);
    // Nomes muito curtos (<=2) dariam falso-positivo dentro de outras palavras.
    if (nome.length >= 3 && alvo.includes(nome)) bump(a.nome, BOOST_NOME);
  }

  return Array.from(scores.entries())
    .map(([aba, score]) => ({ aba, score }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limite);
}

// ─── Ponte celular → PC (src/features/conexoes/comando-bus.ts) ───────────────
// Consideramos o PC "aberto" se bateu ponto nos últimos 90s (batimento a cada 30s).
const PC_ONLINE_JANELA_MS = 90_000;

async function pcOnline(supa: Supa): Promise<boolean> {
  const { data, error } = await supa.from("pc_heartbeat").select("last_seen").maybeSingle();
  if (error || !data?.last_seen) return false;
  return Date.now() - new Date(data.last_seen).getTime() < PC_ONLINE_JANELA_MS;
}

async function enfileirarComandoPc(
  supa: Supa,
  userId: string,
  tipo: string,
  payload: Record<string, unknown>
): Promise<void> {
  const { error } = await supa.from("comandos_pc").insert({ user_id: userId, tipo, payload });
  if (error) throw error;
}

/**
 * Roteia um comando de AÇÃO NO PC pela ponte: se o PC está aberto, enfileira;
 * senão, avisa. (Espelha rotearParaPc de runner-client.ts.)
 */
async function rotearParaPc(
  supa: Supa,
  name: ToolName,
  tipo: string,
  payload: Record<string, unknown>,
  userId: string,
  falaSucesso: string
): Promise<ToolResult> {
  if (!(await pcOnline(supa))) {
    return {
      name,
      result: { enviado: false, motivo: "pc_offline" },
      speech_override:
        "Comandante, seu PC não está aberto agora. Abra o Command Center no computador que eu executo por lá.",
    };
  }
  await enfileirarComandoPc(supa, userId, tipo, payload);
  return { name, result: { enviado: true, via: "ponte" }, speech_override: falaSucesso };
}

// ─── Google Calendar (espelha sincronizarBlocoGoogle — best-effort) ──────────
async function sincronizarBlocoGoogle(supa: Supa, blocoId: string, tz: string): Promise<void> {
  try {
    const { error } = await supa.functions.invoke("gcal-sync", {
      body: { bloco_id: blocoId, acao: "upsert", tz },
    });
    if (error) console.warn("[gcal-sync] falhou (best-effort):", error.message ?? error);
  } catch (e) {
    console.warn("[gcal-sync] exceção (best-effort):", e);
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────
async function pomodoroAtivo(supa: Supa) {
  const { data, error } = await supa.rpc("pomodoro_ativo");
  if (error) throw error;
  return data?.[0] ?? null;
}

// ─── Executor ────────────────────────────────────────────────────────────────
export async function runTool(
  supa: Supa,
  name: ToolName,
  args: Record<string, unknown>,
  ctx: ToolContext
): Promise<ToolResult> {
  switch (name) {
    // ─── Proteção de Pomodoro (não exposta no catálogo; defesa) ───────────
    case "consultar_pomodoro_ativo": {
      const ativo = await pomodoroAtivo(supa);
      return { name, result: { em_foco: !!ativo, sessao: ativo } };
    }

    // ─── Lei de Parkinson (não exposta no catálogo; defesa) ───────────────
    case "consultar_media_por_peso": {
      const peso = Number(args.peso);
      const { data, error } = await supa.rpc("media_logs_por_peso", { p_peso: peso });
      if (error) throw error;
      const mediaMin = Number(data ?? 0);
      return {
        name,
        result: {
          peso,
          media_minutos: mediaMin,
          media_horas: +(mediaMin / 60).toFixed(2),
          amostra_significativa: mediaMin > 0,
        },
      };
    }

    // ─── Criar issue (respeitando Proteção de Pomodoro) ───────────────────
    case "criar_issue": {
      // A aba pode vir do Comandante OU ser DEDUZIDA por significado: se não
      // veio clara, classificamos pelo tema (RAG) e adotamos a melhor aba
      // existente quando a confiança basta; só então pedimos.
      let abaCtx = typeof args.aba_contexto === "string" ? args.aba_contexto.trim() : "";
      let abaDeduzida = false;
      const abaVazia =
        !abaCtx || abaCtx.toLowerCase() === "undefined" || abaCtx.toLowerCase() === "null";
      if (abaVazia) {
        const [sugerida] = await sugerirAbas(
          supa,
          String(args.titulo),
          typeof args.descricao === "string" ? args.descricao : null,
          1
        );
        if (sugerida && sugerida.score >= LIMIAR_ABA_CONFIANTE) {
          abaCtx = sugerida.aba;
          abaDeduzida = true;
        } else {
          throw new Error(
            "Aba não informada e não deu para deduzir com segurança. Pergunte ao Comandante a qual aba esta issue pertence."
          );
        }
      }

      const ativo = await pomodoroAtivo(supa);
      const forcaBacklogIdeia = !!ativo;
      const status = forcaBacklogIdeia
        ? "backlog_ideia"
        : ((args.status as string | undefined) ?? "backlog");

      const payload = {
        user_id: ctx.userId,
        titulo: String(args.titulo),
        descricao:
          typeof args.descricao === "string" && args.descricao.trim() !== ""
            ? args.descricao.trim()
            : null,
        aba_contexto: abaCtx,
        // Peso automático: infere quando dado; sem valor válido → 3 (médio).
        peso: (() => {
          const p = Number(args.peso);
          return Number.isFinite(p) ? Math.min(5, Math.max(1, Math.round(p))) : 3;
        })(),
        urgencia: (() => {
          const u = Number(args.urgencia);
          return Number.isFinite(u) ? Math.min(3, Math.max(1, Math.round(u))) : 2;
        })(),
        status,
        estimativa_horas_calculada:
          args.estimativa_horas_calculada == null
            ? null
            : Number(args.estimativa_horas_calculada),
        prioridade_manha: Boolean(args.prioridade_manha ?? false),
        data_limite:
          typeof args.data_limite === "string" && args.data_limite.trim()
            ? args.data_limite.trim()
            : null,
        origem: "agente_voz" as const,
      };

      const { data, error } = await supa
        .from("issues")
        .insert(payload)
        .select("*")
        .single();
      if (error) throw error;

      // Taxonomista: registra nós/hierarquias no Grafo de Conhecimento
      // (best-effort — a issue já foi criada; não falha o turno se der erro).
      const conhecimento = args.conhecimento;
      if (Array.isArray(conhecimento) && conhecimento.length > 0) {
        const { error: errConh } = await supa.rpc("registrar_conhecimento", {
          p_issue_id: data.id,
          p_conexoes: conhecimento,
        });
        if (errConh) console.error("[registrar_conhecimento]", errConh);
      }

      // Agenda: se o Comandante marcou um HORÁRIO, reserva o bloco no calendário.
      // IMPORTANTE: agendamos MESMO em Modo Foco — uma reunião "dia 10 às 8h" é um
      // compromisso fixo, não "trabalho pra fila". A issue pode ir pro estacionamento
      // (backlog_ideia), mas o calendário tem que registrar o compromisso.
      let agendaFala = "";
      // Rede de segurança: se o modelo largou dia/duração, extrai da fala.
      const extraido = ctx.transcript
        ? extrairAgendamento(ctx.transcript, dataLocal(ctx.tz))
        : {};
      const bloco = normalizarBloco(
        {
          dia:
            typeof args.agendar_dia === "string" && args.agendar_dia.trim()
              ? args.agendar_dia
              : extraido.dia ?? diaLocalHoje(ctx.tz),
          hora: args.agendar_hora,
          duracao_horas:
            args.agendar_duracao_horas != null && Number(args.agendar_duracao_horas) > 0
              ? args.agendar_duracao_horas
              : extraido.duracao_horas,
        },
        payload.peso
      );
      if (bloco) {
        const { data: blocoRow, error: eBloco } = await supa
          .from("agenda_blocos")
          .insert({
            user_id: ctx.userId,
            issue_id: data.id,
            dia: bloco.dia,
            hora: bloco.hora,
            duracao_horas: bloco.duracao_horas,
          })
          .select("id")
          .single();
        if (eBloco) {
          console.error("[agenda_blocos] falha ao agendar", eBloco);
        } else {
          if (blocoRow?.id) await sincronizarBlocoGoogle(supa, blocoRow.id, ctx.tz);
          agendaFala = ` Marquei na agenda pra ${falarDiaHora(bloco.dia, bloco.hora)}.`;
        }
      }

      // Confirmação PRONTA — encerra o turno sem outra ida ao LLM (mais rápido).
      // Em Modo Foco: copy fixa do estacionamento, mas se agendou, avisa também.
      const abaFala = abaDeduzida ? `${abaCtx} — deduzi pelo tema` : abaCtx;
      const confirmacao = forcaBacklogIdeia
        ? `${COPY_PROTECAO_POMODORO}${agendaFala}`
        : `Comandante, registrei "${payload.titulo}" na aba ${abaFala}.${agendaFala} Decole quando quiser.`;
      return {
        name,
        result: {
          issue: data,
          status_final: status,
          em_foco: forcaBacklogIdeia,
          agendado: bloco,
          aba_deduzida: abaDeduzida,
        },
        speech_override: confirmacao,
      };
    }

    // ─── Agendar uma issue EXISTENTE no calendário (dia + hora) ────────────
    case "agendar_bloco": {
      const issueId = typeof args.issue_id === "string" ? args.issue_id.trim() : "";
      if (!issueId) throw new Error("Informe a issue a agendar (issue_id).");
      const { data: issue, error: eIssue } = await supa
        .from("issues")
        .select("id, titulo, peso")
        .eq("id", issueId)
        .single();
      if (eIssue || !issue) throw new Error("Issue não encontrada para agendar.");

      const bloco = normalizarBloco(
        { dia: args.dia, hora: args.hora, duracao_horas: args.duracao_horas },
        issue.peso ?? 3
      );
      if (!bloco) throw new Error("Dia/hora inválidos: use dia YYYY-MM-DD e hora 0–23.");

      const { data: novo, error: eBloco } = await supa
        .from("agenda_blocos")
        .insert({
          user_id: ctx.userId,
          issue_id: issue.id,
          dia: bloco.dia,
          hora: bloco.hora,
          duracao_horas: bloco.duracao_horas,
        })
        .select("id")
        .single();
      if (eBloco) throw eBloco;
      if (novo?.id) await sincronizarBlocoGoogle(supa, novo.id, ctx.tz);
      return {
        name,
        result: { bloco: novo },
        speech_override: `Feito, Comandante. Agendei "${issue.titulo}" pra ${falarDiaHora(bloco.dia, bloco.hora)}.`,
      };
    }

    // ─── Ciclo (issue recorrente): a IA captura a regra; o SQL calcula datas ─
    case "criar_recorrencia": {
      const abaCtx = typeof args.aba_contexto === "string" ? args.aba_contexto.trim() : "";
      if (!abaCtx || abaCtx.toLowerCase() === "undefined" || abaCtx.toLowerCase() === "null") {
        throw new Error(
          "Aba não informada. Pergunte ao Comandante a qual aba este ciclo pertence antes de criá-lo."
        );
      }
      const montado = montarParamsRecorrencia(args, abaCtx);
      if ("erro" in montado) throw new Error(montado.erro);

      const { data, error } = await supa.rpc("criar_recorrencia", montado.params);
      if (error) throw error;

      const resultado = data as {
        recorrencia?: {
          frequencia: string;
          intervalo?: number | null;
          dia_do_mes?: number | null;
          dia_da_semana?: number | null;
          mes_do_ano?: number | null;
          agenda_hora?: number | null;
        };
        materializacao?: { blocos?: string[] };
      } | null;

      // Se a ocorrência de hoje já materializou, espelha os blocos no Google
      // (best-effort).
      const blocos = resultado?.materializacao?.blocos ?? [];
      for (const id of blocos) await sincronizarBlocoGoogle(supa, id, ctx.tz);

      const rec = resultado?.recorrencia;
      const desc = rec ? descreverRecorrencia(rec) : "recorrente";
      return {
        name,
        result: data,
        speech_override: `Fechado, Comandante. Criei o ciclo "${montado.params.p_titulo}" — ${desc}.`,
      };
    }

    // ─── Combate ao Efeito Zeigarnik (issues-filhas na hierarquia) ─────────
    case "dividir_em_sub_issues": {
      const issueId = String(args.issue_id);
      const { data: mae } = await supa
        .from("issues")
        .select("aba_contexto")
        .eq("id", issueId)
        .single();
      const aba = mae?.aba_contexto ?? "Geral";
      const filhas = (args.sub_issues as Array<{ titulo: string }>).map((s) => ({
        user_id: ctx.userId,
        parent_id: issueId,
        titulo: String(s.titulo),
        aba_contexto: aba,
        peso: 1,
        status: "backlog",
        origem: "agente_voz",
      }));
      const { data, error } = await supa.from("issues").insert(filhas).select("*");
      if (error) throw error;
      return { name, result: { criadas: data ?? [] } };
    }

    // ─── Combate à Fadiga Decisória ────────────────────────────────────────
    case "priorizar_dia": {
      const { data, error } = await supa.rpc("briefing_matinal", {
        p_aba_contexto: (args.aba_contexto as string | undefined) ?? null,
      });
      if (error) throw error;
      return { name, result: { fila: data ?? [] } };
    }

    // ─── Listar issues de uma aba (retrieval determinístico — descrever) ──
    case "listar_issues_aba": {
      const nomeAba = typeof args.aba_contexto === "string" ? args.aba_contexto.trim() : "";
      if (!nomeAba) throw new Error("Informe a aba para listar as issues.");
      const { data: abasRows, error: eAbas } = await supa.from("abas").select("id, nome");
      if (eAbas) throw eAbas;
      const abaId = resolverAbaPorNome(nomeAba, (abasRows ?? []) as Array<{ id: string; nome: string }>)?.id;
      if (!abaId) return { name, result: { erro: `Aba "${nomeAba}" não encontrada.` } };
      const incluir = args.incluir_descendentes === false ? false : true;
      const { data, error } = await supa.rpc("listar_issues_aba", {
        p_aba_id: abaId,
        p_incluir_descendentes: incluir,
      });
      if (error) throw error;
      return { name, result: { aba: nomeAba, issues: data ?? [] } };
    }

    // ─── Precedentes semânticos (pilar vetorial — reaproveitar solução) ───
    case "buscar_solucao_parecida": {
      const titulo = typeof args.titulo === "string" ? args.titulo.trim() : "";
      const descricao = typeof args.descricao === "string" ? args.descricao.trim() : "";
      const texto = [titulo, descricao].filter(Boolean).join(". ");
      if (!texto) return { name, result: { precedentes: [] } };
      const { data: emb, error: eEmb } = await supa.functions.invoke("embed", {
        body: { input: texto },
      });
      const vetor = (emb as { embedding?: number[] } | null)?.embedding;
      if (eEmb || !Array.isArray(vetor)) {
        return { name, result: { precedentes: [], indisponivel: true } };
      }
      const { data, error } = await supa.rpc("match_precedentes", {
        p_query_embedding: `[${vetor.join(",")}]`,
        p_limite: 3,
      });
      if (error) throw error;
      return { name, result: { precedentes: data ?? [] } };
    }

    // ─── Capacidade EXATA (pilar determinístico — a IA NUNCA calcula) ─────
    case "recomendar_capacidade": {
      const nomeAba = typeof args.aba_contexto === "string" ? args.aba_contexto.trim() : "";
      if (!nomeAba) throw new Error("Informe a aba para consultar a capacidade.");
      // Resolve o id pelo nome (case-insensitive) — RLS já limita ao Comandante.
      const { data: abasRows, error: eAbas } = await supa.from("abas").select("id, nome");
      if (eAbas) throw eAbas;
      const abaId = resolverAbaPorNome(nomeAba, (abasRows ?? []) as Array<{ id: string; nome: string }>)?.id;
      if (!abaId) return { name, result: { erro: `Aba "${nomeAba}" não encontrada.` } };
      const incluir = args.incluir_descendentes === false ? false : true;
      const { data, error } = await supa.rpc("capacidade_exata", {
        p_aba_id: abaId,
        p_incluir_descendentes: incluir,
      });
      if (error) throw error;
      return { name, result: data };
    }

    // ─── Gamificação ───────────────────────────────────────────────────────
    case "creditar_stardust": {
      const { data, error } = await supa.rpc("creditar_stardust", {
        p_quantidade: Number(args.quantidade),
        p_sessao_id: (args.sessao_id as string | undefined) ?? null,
      });
      if (error) throw error;
      return { name, result: data?.[0] ?? null };
    }

    // ─── Vendas/faturamento na ApolloOS (números exatos — regra de ouro) ───
    // A Edge Function `apollo-consulta` guarda a service key da Apollo e só
    // executa consultas nomeadas (RPCs de relatório no banco da plataforma).
    case "consultar_vendas_loja": {
      const consulta = typeof args.consulta === "string" ? args.consulta.trim() : "";
      const loja = typeof args.loja === "string" ? args.loja.trim() : "";
      if (!consulta) throw new Error("Informe a consulta (faturamento, vendas_resumo ou pedidos_recentes).");
      if (!loja) throw new Error("Informe a loja a consultar (ex.: 'Eletronados').");
      const { data, error } = await supa.functions.invoke("apollo-consulta", {
        body: {
          consulta,
          loja,
          email: typeof args.email === "string" && args.email.trim() ? args.email.trim() : undefined,
          periodo: typeof args.periodo === "string" ? args.periodo : undefined,
          de: typeof args.de === "string" ? args.de : undefined,
          ate: typeof args.ate === "string" ? args.ate : undefined,
          limite: args.limite == null ? undefined : Number(args.limite),
        },
      });
      if (error) {
        // Degrada em silêncio (função não publicada/sem secrets): o agente avisa
        // que a consulta está indisponível — nunca inventa número.
        return { name, result: { erro: "Consulta à ApolloOS indisponível no momento.", indisponivel: true } };
      }
      return { name, result: data };
    }

    // ─── Abrir um programa no PC do Comandante (via ponte) ────────────────
    case "abrir_programa": {
      const nome = typeof args.nome === "string" ? args.nome.trim() : "";
      if (!nome) throw new Error("Informe o nome do programa a abrir.");
      return rotearParaPc(
        supa,
        name,
        "abrir_programa",
        { nome },
        ctx.userId,
        `Mandei abrir ${nome} no seu PC, Comandante.`
      );
    }

    // ─── Resolver uma issue no Claude Code (via ponte; o PC monta o brief) ─
    case "resolver_issue_no_claude": {
      const issueId = typeof args.issue_id === "string" ? args.issue_id.trim() : "";
      const titulo = typeof args.titulo === "string" ? args.titulo.trim() : "";
      if (!issueId && !titulo) {
        throw new Error("Diga qual issue o Claude deve resolver (título ou id).");
      }

      const cols = "id, titulo, descricao, aba_contexto, peso, urgencia, data_limite";
      // Por id (exato) ou, sem id, a issue mais recente cujo título casa. RLS já
      // limita ao Comandante.
      const { data: issue, error } = issueId
        ? await supa.from("issues").select(cols).eq("id", issueId).single()
        : await supa
            .from("issues")
            .select(cols)
            .ilike("titulo", `%${titulo}%`)
            .order("created_at", { ascending: false })
            .limit(1)
            .maybeSingle();
      if (error) throw error;
      if (!issue) {
        throw new Error(`Não encontrei a issue ${issueId || `"${titulo}"`} para resolver.`);
      }

      return rotearParaPc(
        supa,
        name,
        "resolver_issue_no_claude",
        { issue_id: issue.id },
        ctx.userId,
        `Mandei o Claude Code resolver "${issue.titulo}" no seu PC, Comandante.`
      );
    }

    // ─── Enviar mensagem no WhatsApp (via ponte; o PC envia) ──────────────
    case "enviar_whatsapp": {
      const contato = typeof args.contato === "string" ? args.contato.trim() : "";
      const mensagem = typeof args.mensagem === "string" ? args.mensagem.trim() : "";
      const comoAudio = args.audio === true;
      if (!contato || !mensagem) throw new Error("Informe o contato e a mensagem do WhatsApp.");
      return rotearParaPc(
        supa,
        name,
        "enviar_whatsapp",
        { contato, mensagem, audio: comoAudio },
        ctx.userId,
        `Mandei ${comoAudio ? "seu áudio" : "sua mensagem"} pro ${contato} pelo seu PC, Comandante.`
      );
    }

    // ─── Listas (mercado, dieta, academia) — RPCs puras ───────────────────
    case "adicionar_item_lista": {
      const lista = typeof args.lista === "string" ? args.lista.trim() : "";
      const item = typeof args.item === "string" ? args.item.trim() : "";
      if (!lista) throw new Error("Informe a lista onde adicionar o item.");
      if (!item) throw new Error("Informe o item a adicionar.");
      const quantidade =
        typeof args.quantidade === "string" && args.quantidade.trim() ? args.quantidade.trim() : null;
      const { data, error } = await supa.rpc("adicionar_item_lista", {
        p_lista: lista,
        p_texto: item,
        p_quantidade: quantidade,
      });
      if (error) throw error;
      const res = data as {
        lista?: { nome?: string };
        item?: { quantidade?: string | null };
        criou_lista?: boolean;
      } | null;
      const nomeLista = res?.lista?.nome ?? lista;
      const qtd = res?.item?.quantidade ? `${res.item.quantidade} de ` : "";
      const criou = res?.criou_lista ? ` Criei a lista ${nomeLista} agora.` : "";
      return {
        name,
        result: data,
        speech_override: `Anotado, Comandante. Botei ${qtd}${item} na lista ${nomeLista}.${criou}`,
      };
    }

    case "criar_lista": {
      const nome = typeof args.nome === "string" ? args.nome.trim() : "";
      if (!nome) throw new Error("Informe o nome da lista a criar.");
      const { data, error } = await supa.rpc("criar_lista", { p_nome: nome });
      if (error) throw error;
      const res = data as { lista?: { nome?: string }; criou?: boolean } | null;
      const nomeLista = res?.lista?.nome ?? nome;
      return {
        name,
        result: data,
        speech_override: res?.criou
          ? `Pronto, Comandante. Criei a lista ${nomeLista}. É só ditar os itens.`
          : `Você já tem a lista ${nomeLista}, Comandante. É só me dizer o que adicionar.`,
      };
    }

    case "marcar_item_lista": {
      const lista = typeof args.lista === "string" ? args.lista.trim() : "";
      const item = typeof args.item === "string" ? args.item.trim() : "";
      if (!lista) throw new Error("Informe a lista do item.");
      if (!item) throw new Error("Informe o item a marcar.");
      const feito = args.feito === false ? false : true;
      const { data, error } = await supa.rpc("marcar_item_lista", {
        p_lista: lista,
        p_texto: item,
        p_marcado: feito,
      });
      if (error) throw error;
      const res = data as {
        item?: { texto?: string };
        lista?: { nome?: string };
        erro?: string;
      } | null;
      if (res?.erro) {
        const fala =
          res.erro === "lista_nao_encontrada"
            ? `Comandante, você ainda não tem a lista ${lista}.`
            : `Não achei "${item}" na lista ${lista}, Comandante.`;
        return { name, result: data, speech_override: fala };
      }
      const texto = res?.item?.texto ?? item;
      const nomeLista = res?.lista?.nome ?? lista;
      return {
        name,
        result: data,
        speech_override: feito
          ? `Feito, Comandante. Marquei "${texto}" na lista ${nomeLista}.`
          : `Ok, Comandante. Desmarquei "${texto}" na lista ${nomeLista}.`,
      };
    }

    case "remover_item_lista": {
      const lista = typeof args.lista === "string" ? args.lista.trim() : "";
      const item = typeof args.item === "string" ? args.item.trim() : "";
      if (!lista) throw new Error("Informe a lista do item.");
      if (!item) throw new Error("Informe o item a remover.");
      const { data, error } = await supa.rpc("remover_item_lista", {
        p_lista: lista,
        p_texto: item,
      });
      if (error) throw error;
      const res = data as {
        removido?: boolean;
        texto?: string;
        lista?: { nome?: string };
        erro?: string;
      } | null;
      if (res?.erro) {
        const fala =
          res.erro === "lista_nao_encontrada"
            ? `Comandante, você ainda não tem a lista ${lista}.`
            : `Não achei "${item}" na lista ${lista}, Comandante.`;
        return { name, result: data, speech_override: fala };
      }
      const texto = res?.texto ?? item;
      const nomeLista = res?.lista?.nome ?? lista;
      return {
        name,
        result: data,
        speech_override: `Removi "${texto}" da lista ${nomeLista}, Comandante.`,
      };
    }

    // ─── Ler uma lista (ou o panorama) — o agente narra o resultado ───────
    case "ver_lista": {
      const lista = typeof args.lista === "string" && args.lista.trim() ? args.lista.trim() : null;
      const { data, error } = await supa.rpc("ver_lista", { p_lista: lista });
      if (error) throw error;
      return { name, result: data };
    }
  }
}
