// ─────────────────────────────────────────────────────────────────────────────
// Catálogo de ferramentas (function calling) do Agente Operacional — CÓPIA
// VERBATIM de `src/lib/ai/tools.ts`. Ao mudar lá, espelhe aqui (e vice-versa).
// As implementações da porta Deno ficam em `runner.ts` (desta pasta).
// ─────────────────────────────────────────────────────────────────────────────
import type { ToolSchema } from "./tipos.ts";

// NOTA de velocidade: o estado de Foco (Pomodoro) e as médias históricas por
// dificuldade são PRÉ-CARREGADOS no contexto do turno (ver index.ts). Por
// isso NÃO expomos as ferramentas `consultar_pomodoro_ativo` e
// `consultar_media_por_peso` — cada uma custava uma ida a mais ao LLM. A
// proteção de Foco continua garantida no runner (força 'backlog_ideia').
export const TOOLS: ToolSchema[] = [
  {
    type: "function",
    function: {
      name: "criar_issue",
      description:
        "Cria uma nova issue. Respeite a Proteção de Pomodoro: se houver sessão ativa, salve com status='backlog_ideia'.",
      parameters: {
        type: "object",
        properties: {
          titulo: { type: "string", minLength: 3 },
          descricao: {
            type: "string",
            description:
              "Descrição/detalhes opcionais da issue (o que fazer, contexto, links). Só preencha quando o Comandante ditar detalhes reais; NUNCA invente conteúdo.",
          },
          aba_contexto: {
            type: "string",
            description:
              "Aba (contexto) do Command Center, ex.: 'ApolloOS'. Se o Comandante NOMEAR a aba, use-a. Se ele NÃO disser a aba, OMITA este campo: o sistema DEDUZ a aba certa pelo tema do problema (classificação semântica no RAG). Não invente nem fique perguntando à toa.",
          },
          peso: {
            type: "integer",
            minimum: 1,
            maximum: 5,
            description:
              "Dificuldade (1=trivial … 5=muito difícil). NÃO pergunte ao Comandante: INFIRA da tarefa. Se não der para inferir, omita (o sistema usa 3=médio). Só informe o valor que o Comandante ditar explicitamente.",
          },
          urgencia: {
            type: "integer",
            minimum: 1,
            maximum: 3,
            description: "Urgência: 1=pouca, 2=média, 3=muita. Dirige a prioridade. Default 2.",
          },
          status: {
            type: "string",
            enum: ["backlog", "backlog_ideia", "em_orbita"],
          },
          estimativa_horas_calculada: {
            type: "number",
            minimum: 0,
            description:
              "Horas calibradas pela Lei de Parkinson. Use a ferramenta consultar_media_por_peso antes de preencher.",
          },
          prioridade_manha: {
            type: "boolean",
            description: "true para empurrar a tarefa para o horário de maior energia (manhã).",
          },
          data_limite: {
            type: "string",
            description:
              "Data limite opcional no formato YYYY-MM-DD. Converta prazos relativos ('amanhã', 'sexta', 'dia 20') usando a Data de hoje fornecida no contexto. Omita se não houver prazo.",
          },
          conhecimento: {
            type: "array",
            description:
              "Taxonomia da issue para o Grafo de Conhecimento: pares nó-pai → nó-filho extraídos do que o Comandante ditou. Aja como taxonomista, com liberdade para definir tags e hierarquias (ex.: [{no_pai:'Tecnologia', no_filho:'Celular'}, {no_pai:'Celular', no_filho:'Bateria'}]). Use termos canônicos, curtos e reutilizáveis. Deixe vazio se não houver conhecimento a extrair.",
            items: {
              type: "object",
              properties: {
                no_pai: { type: "string", minLength: 1 },
                no_filho: { type: "string", minLength: 1 },
              },
              required: ["no_pai", "no_filho"],
              additionalProperties: false,
            },
          },
          agendar_hora: {
            type: "integer",
            minimum: 0,
            maximum: 23,
            description:
              "AGENDA NO CALENDÁRIO. Preencha SEMPRE que o Comandante marcar um HORÁRIO para a tarefa (ex.: 'reunião às 4 da tarde' → 16; 'ligar pra mãe às 18h' → 18; 'de manhã' ≈ 9; 'meio-dia' = 12; '8 da noite' = 20). É a hora de início, 0–23 no relógio local; tarde/noite = +12. Preenchendo este campo, a issue já nasce marcada na agenda. OMITA se NÃO houver horário (um mero prazo 'até sexta' vai em data_limite, não aqui).",
          },
          agendar_dia: {
            type: "string",
            description:
              "Dia do compromisso em YYYY-MM-DD. PREENCHA SEMPRE que o Comandante indicar um dia — 'hoje', 'amanhã', 'sexta', 'dia 20' — convertendo pela Data de hoje do contexto. Se você reconheceu um dia na fala, é OBRIGATÓRIO preencher aqui. Só deixe vazio quando ele realmente não disser dia nenhum (aí o sistema usa hoje).",
          },
          agendar_duracao_horas: {
            type: "number",
            minimum: 0.25,
            description:
              "Quantas horas o compromisso vai durar. PREENCHA SEMPRE que o Comandante disser a duração — 'umas 3 horas' → 3; 'meia hora' → 0.5; 'o dia todo' ≈ 8. Se você reconheceu a duração na fala, é OBRIGATÓRIO preencher aqui. Só deixe vazio quando ele não mencionar duração (aí o sistema deriva da dificuldade).",
          },
        },
        required: ["titulo"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "agendar_bloco",
      description:
        "Agenda no CALENDÁRIO uma issue que JÁ EXISTE (dia + hora), reservando horas. Use quando o Comandante pedir para marcar/colocar na agenda uma issue existente — você tem o issue_id de um criar_issue anterior ou de listar_issues_aba. Para criar E agendar de uma vez, prefira o campo 'agenda' de criar_issue.",
      parameters: {
        type: "object",
        properties: {
          issue_id: { type: "string", description: "UUID da issue a agendar." },
          dia: {
            type: "string",
            description:
              "Dia em YYYY-MM-DD. Converta relativos pela Data de hoje ('hoje', 'amanhã', 'sexta').",
          },
          hora: {
            type: "integer",
            minimum: 0,
            maximum: 23,
            description:
              "Hora de início 0–23 (local). Tarde/noite = +12 ('4 da tarde'=16). 'às 4' sem período ≈ tarde (16).",
          },
          duracao_horas: {
            type: "number",
            minimum: 0.25,
            description: "Horas reservadas; omita para o sistema derivar da dificuldade.",
          },
        },
        required: ["issue_id", "dia", "hora"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "criar_recorrencia",
      description:
        "Cria um CICLO (issue recorrente): uma REGRA que gera a issue automaticamente toda vez que o dia chega. Use quando o Comandante pedir algo que se REPETE — 'me lembra todo dia 5 de pagar o aluguel', 'toda segunda revisar metas', 'todo mês', 'todo ano'. NÃO calcule datas: só capture os PEDAÇOS da regra (frequência, dia, hora) — o sistema calcula as datas sozinho. Para uma tarefa ÚNICA (sem repetição), use criar_issue.",
      parameters: {
        type: "object",
        properties: {
          titulo: { type: "string", minLength: 3, description: "Título da issue que nascerá a cada ciclo (ex.: 'Pagar aluguel')." },
          aba_contexto: { type: "string", description: "Aba (contexto) do ciclo, ex.: 'Pessoal'." },
          descricao: {
            type: "string",
            description: "Detalhes opcionais. NUNCA invente — só o que o Comandante ditar.",
          },
          frequencia: {
            type: "string",
            enum: ["diaria", "semanal", "mensal", "anual"],
            description:
              "Cadência: 'diaria' (todo dia / a cada N dias), 'semanal' (toda <dia da semana>), 'mensal' (todo dia N do mês — o caso do aluguel), 'anual' (toda data por ano).",
          },
          intervalo: {
            type: "integer",
            minimum: 1,
            description: "'A cada N' (default 1). Ex.: 'a cada 2 semanas' → frequencia='semanal', intervalo=2.",
          },
          dia_do_mes: {
            type: "integer",
            minimum: 1,
            maximum: 31,
            description: "Dia do mês (1–31) para 'mensal' e 'anual'. Ex.: 'todo dia 5' → 5. Se o mês não tiver o dia (31 em fev), cai no último dia.",
          },
          dia_da_semana: {
            type: "integer",
            minimum: 0,
            maximum: 6,
            description: "Dia da semana para 'semanal': 0=domingo, 1=segunda, 2=terça, 3=quarta, 4=quinta, 5=sexta, 6=sábado. Ex.: 'toda segunda' → 1.",
          },
          mes_do_ano: {
            type: "integer",
            minimum: 1,
            maximum: 12,
            description: "Mês (1–12) para 'anual'. Ex.: 'todo 25 de dezembro' → mes_do_ano=12, dia_do_mes=25.",
          },
          agenda_hora: {
            type: "integer",
            minimum: 0,
            maximum: 23,
            description:
              "Hora (0–23) para AGENDAR cada ocorrência no calendário. Preencha se houver horário ('às 14h' → 14; 'de manhã' ≈ 9). Omita se o Comandante não marcar hora — aí o ciclo só cria a issue, sem bloco.",
          },
          agenda_duracao_horas: {
            type: "number",
            minimum: 0.25,
            description: "Duração do bloco de cada ocorrência; omita para derivar da dificuldade.",
          },
          a_partir_de: {
            type: "string",
            description:
              "Data YYYY-MM-DD em que o ciclo começa a valer (default: hoje). Só preencha se o Comandante disser 'a partir de tal dia'.",
          },
        },
        required: ["titulo", "aba_contexto", "frequencia"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "dividir_em_sub_issues",
      description:
        "Combate ao Efeito Zeigarnik: divide uma issue em issues-filhas (hierarquia). Cada item vira uma issue-filha completa da mãe, herdando a aba dela.",
      parameters: {
        type: "object",
        properties: {
          issue_id: { type: "string", description: "UUID da issue pai." },
          sub_issues: {
            type: "array",
            minItems: 2,
            items: {
              type: "object",
              properties: {
                titulo: { type: "string", minLength: 2 },
                ordem: { type: "integer", minimum: 0 },
              },
              required: ["titulo"],
              additionalProperties: false,
            },
          },
        },
        required: ["issue_id", "sub_issues"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "priorizar_dia",
      description:
        "Combate à Fadiga Decisória: retorna a fila ordenada de issues (mais complexas pela manhã).",
      parameters: {
        type: "object",
        properties: {
          aba_contexto: { type: "string", description: "Filtra por aba; opcional." },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "listar_issues_aba",
      description:
        "Lista as issues ABERTAS de uma aba COM DETALHES (título, descrição, peso, urgência, status, prazo) para você poder DESCREVÊ-LAS ao Comandante. Use quando ele pedir para ver/listar/descrever as issues ou tarefas de uma aba. (Para só a CONTAGEM ou a carga agregada, use recomendar_capacidade.)",
      parameters: {
        type: "object",
        properties: {
          aba_contexto: {
            type: "string",
            description: "Nome da aba cujas issues listar (ex.: 'Pessoal').",
          },
          incluir_descendentes: {
            type: "boolean",
            description: "Inclui as sub-abas descendentes. Default true.",
          },
        },
        required: ["aba_contexto"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "buscar_solucao_parecida",
      description:
        "Busca no histórico soluções de issues JÁ FINALIZADAS parecidas (por SIGNIFICADO) com a issue atual. Use ao criar ou discutir uma issue para sugerir REAPROVEITAR uma solução passada. Retorna título, resumo da solução e quando foi resolvida. Vazio = nada parecido (siga sem inventar).",
      parameters: {
        type: "object",
        properties: {
          titulo: { type: "string", description: "Título/assunto da issue atual." },
          descricao: { type: "string", description: "Descrição/detalhes, se houver." },
        },
        required: ["titulo"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "recomendar_capacidade",
      description:
        "Consulta a CAPACIDADE EXATA (números determinísticos vindos do banco) de uma aba. Devolve soma de peso e horas ABERTAS, carga agregada, WIP, vencidas e horas livres HOJE. REGRA DE OURO: você NUNCA calcula esses números — chame esta ferramenta e leia o resultado. Use antes de comentar a carga/capacidade de uma aba, ou antes de criar uma issue pesada (peso 4–5) nela.",
      parameters: {
        type: "object",
        properties: {
          aba_contexto: {
            type: "string",
            description: "Nome da aba a inspecionar (ex.: 'ApolloOS').",
          },
          incluir_descendentes: {
            type: "boolean",
            description:
              "Inclui as sub-abas descendentes na conta (espelha o filtro do app). Default true.",
          },
        },
        required: ["aba_contexto"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "creditar_stardust",
      description:
        "Credita Stardusts ao Comandante após um Pomodoro sem interrupção e retorna o novo saldo/patente.",
      parameters: {
        type: "object",
        properties: {
          quantidade: { type: "integer", minimum: 1 },
          sessao_id: {
            type: "string",
            description: "UUID da sessão de Pomodoro a marcar como creditada (opcional).",
          },
        },
        required: ["quantidade"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "abrir_programa",
      description:
        "Abre/executa um PROGRAMA ou app no computador do Comandante. Use quando ele mandar ABRIR, RODAR ou INICIAR algo — 'abre o Spotify', 'roda o VS Code', 'abre a calculadora', 'inicia o Chrome'. NÃO é uma issue nem compromisso: é só abrir o app. Só funciona no aplicativo de DESKTOP.",
      parameters: {
        type: "object",
        properties: {
          nome: {
            type: "string",
            description:
              "Nome do programa como o Comandante falou (ex.: 'Spotify', 'VS Code', 'bloco de notas', 'calculadora', 'Chrome'). Passe SÓ o nome; nunca invente caminho de arquivo — o sistema resolve o programa sozinho.",
          },
        },
        required: ["nome"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "consultar_vendas_loja",
      description:
        "Consulta NÚMEROS EXATOS de uma loja na plataforma ApolloOS: faturamento, vendas realizadas × estornadas/devolvidas, pedidos recentes e mudanças de status. REGRA DE OURO: você NUNCA calcula — os números vêm prontos do banco da Apollo; cite VERBATIM. Use quando o Comandante perguntar sobre faturamento, vendas, estornos, devoluções, pedidos ou mudanças de status de uma loja (ex.: 'quanto a Eletronados faturou esse ano?', 'teve venda hoje?', 'algum status mudou hoje?'). Se o resultado vier com 'ambiguo' (mais de uma loja com o mesmo nome), PERGUNTE ao Comandante qual delas citando os e-mails, e repita com 'email' preenchido.",
      parameters: {
        type: "object",
        properties: {
          consulta: {
            type: "string",
            enum: ["faturamento", "vendas_resumo", "pedidos_recentes", "status_alterados"],
            description:
              "'faturamento' = quanto a loja faturou no período; 'vendas_resumo' = realizadas × estornadas/devolvidas (contagens e valores); 'pedidos_recentes' = últimas vendas com status; 'status_alterados' = vendas que MUDARAM de status no período (entrega, recebimento ML, cancelamento, devolução — com de→para).",
          },
          loja: {
            type: "string",
            description:
              "Nome da loja como o Comandante falou (ex.: 'Eletronados'). O sistema resolve a loja sozinho; NUNCA invente id.",
          },
          email: {
            type: "string",
            description:
              "E-mail da loja, SÓ para desambiguar quando a consulta anterior voltou 'ambiguo' (várias lojas com o mesmo nome) e o Comandante disse qual é (ex.: 'contato@eletronados.com.br'). Nunca invente e-mail.",
          },
          periodo: {
            type: "string",
            enum: ["hoje", "ontem", "semana", "mes", "ano", "total", "personalizado"],
            description:
              "Período para faturamento/vendas_resumo/status_alterados. Converta a fala: 'hoje'→hoje, 'ontem'→ontem, 'essa semana'→semana, 'esse mês'→mes, 'esse ano'→ano, 'desde sempre'→total. Datas específicas → 'personalizado' + de/ate. NÃO calcule o intervalo: o banco resolve as datas. Default: mes (status_alterados: hoje).",
          },
          de: {
            type: "string",
            description: "Início YYYY-MM-DD, SÓ quando periodo='personalizado'.",
          },
          ate: {
            type: "string",
            description: "Fim YYYY-MM-DD, SÓ quando periodo='personalizado'.",
          },
          limite: {
            type: "integer",
            minimum: 1,
            maximum: 20,
            description: "Quantos pedidos trazer em pedidos_recentes (default 5).",
          },
        },
        required: ["consulta", "loja"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "resolver_issue_no_claude",
      description:
        "Abre o Claude Code no repositório do Comandante e manda ele RESOLVER uma issue (usa a assinatura do Claude). Use quando ele disser 'manda o Claude resolver', 'pede pro Claude arrumar essa issue', 'resolve isso no Claude/VS Code'. Passe o issue_id se você tiver (de um criar_issue ou listar_issues_aba recente); senão passe o titulo que ele citou e eu localizo a issue aberta mais recente. Só funciona no app desktop.",
      parameters: {
        type: "object",
        properties: {
          issue_id: {
            type: "string",
            description: "UUID da issue a resolver (preferível, quando você já tem).",
          },
          titulo: {
            type: "string",
            description:
              "Título (ou parte dele) da issue, quando NÃO houver issue_id. Localizo a issue mais recente que casa.",
          },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "enviar_whatsapp",
      description:
        "Envia uma MENSAGEM (texto ou ÁUDIO) no WhatsApp para um contato do Comandante. Use quando ele mandar avisar/falar/mandar recado — 'fala pro Pablo que tô chegando', 'manda mensagem pra minha mãe', 'manda um áudio pro João'. Passe o CONTATO como ele falou (o sistema resolve o número na agenda).",
      parameters: {
        type: "object",
        properties: {
          contato: {
            type: "string",
            description: "Nome do contato como o Comandante falou (ex.: 'Pablo', 'mãe', 'João').",
          },
          mensagem: {
            type: "string",
            description:
              "TEXTO (audio=false): redija na 1ª pessoa do Comandante (o que ELE mandaria: 'Tô chegando'). FORMATE bonito quando ajudar (avisos, dados, listas): emojis com moderação + formatação do WhatsApp — *negrito* com UM asterisco (NUNCA dois), _itálico_ com underline. ÁUDIO (audio=true): redija em 3ª PESSOA, como quem entrega o recado ('Oi! O Comandante pediu pra te avisar que tá chegando') — SEM markdown, SEM emojis (é fala).",
          },
          audio: {
            type: "boolean",
            description:
              "true quando o Comandante pedir um ÁUDIO / mensagem de voz ('manda um áudio', 'manda por voz'). Aí a 'mensagem' vai em 3ª pessoa e o sistema gera e envia a voz. Default false (texto).",
          },
        },
        required: ["contato", "mensagem"],
        additionalProperties: false,
      },
    },
  },
  // ── Listas (mercado, dieta, academia…) — itens marcáveis, fora das issues ──
  {
    type: "function",
    function: {
      name: "adicionar_item_lista",
      description:
        "Adiciona um ITEM a uma LISTA marcável do Comandante (compras, dieta, treino) — 'adiciona arroz na lista de mercado', 'põe peito de frango na dieta', 'coloca esteira na academia'. A lista é encontrada pelo NOME; se NÃO existir, é criada automaticamente. NÃO é uma issue/tarefa nem compromisso — é só um item de lista. Para uma tarefa com prazo/agenda, use criar_issue.",
      parameters: {
        type: "object",
        properties: {
          lista: {
            type: "string",
            description:
              "Nome da lista como o Comandante falou (ex.: 'mercado', 'dieta', 'academia'). Se ele não nomear a lista mas o contexto for claro (ex.: 'compra' → mercado), use o nome óbvio; senão, pergunte de qual lista.",
          },
          item: {
            type: "string",
            minLength: 1,
            description: "O item a adicionar, curto (ex.: 'Arroz', 'Peito de frango', 'Esteira 20 min').",
          },
          quantidade: {
            type: "string",
            description:
              "Quantidade dita, texto livre ('2kg', '3', 'meia dúzia', '2 caixas'). OMITA se o Comandante não disser quantidade — nunca invente.",
          },
        },
        required: ["lista", "item"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "criar_lista",
      description:
        "Cria uma LISTA VAZIA pelo nome — use SÓ quando o Comandante pedir para criar/começar uma lista SEM já dizer um item ('cria uma lista de academia', 'começa uma lista de viagem'). Se ele já disser um item ('adiciona X na lista Y'), use adicionar_item_lista (ela cria a lista sozinha). Idempotente: se a lista já existir, apenas a reaproveita.",
      parameters: {
        type: "object",
        properties: {
          nome: { type: "string", minLength: 1, description: "Nome da lista (ex.: 'Mercado', 'Dieta', 'Academia')." },
        },
        required: ["nome"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "marcar_item_lista",
      description:
        "MARCA (ou desmarca) um item de uma lista como comprado/feito — 'já comprei o arroz', 'risca o pão da lista', 'marca a esteira como feita', 'desmarca o leite'. O item é encontrado pelo TEXTO dentro da lista. Isto NÃO apaga o item; só liga/desliga o check. Para tirar o item da lista de vez, use remover_item_lista.",
      parameters: {
        type: "object",
        properties: {
          lista: { type: "string", description: "Nome da lista onde está o item (ex.: 'mercado')." },
          item: { type: "string", description: "O item a marcar, como o Comandante falou (ex.: 'arroz'). Casa por texto." },
          feito: {
            type: "boolean",
            description: "true = marcar como comprado/feito (default); false = desmarcar ('desmarca o leite').",
          },
        },
        required: ["lista", "item"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "remover_item_lista",
      description:
        "REMOVE (apaga de vez) um item de uma lista — 'tira o refrigerante da lista de mercado', 'apaga o pão', 'remove a esteira da academia'. O item é encontrado pelo TEXTO. Diferente de marcar_item_lista (que só marca como feito): aqui o item some da lista.",
      parameters: {
        type: "object",
        properties: {
          lista: { type: "string", description: "Nome da lista de onde tirar o item." },
          item: { type: "string", description: "O item a remover, como o Comandante falou. Casa por texto." },
        },
        required: ["lista", "item"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "ver_lista",
      description:
        "Lê uma lista para você DESCREVER ao Comandante — 'o que tem na minha lista de mercado?', 'lê a dieta', 'quais listas eu tenho?'. Com 'lista' preenchida, traz os itens (pendentes e marcados) daquela lista. SEM 'lista', traz o panorama de TODAS as listas com quantos itens cada uma tem. NÃO invente itens: descreva só o que a ferramenta retornar.",
      parameters: {
        type: "object",
        properties: {
          lista: {
            type: "string",
            description:
              "Nome da lista a ler (ex.: 'mercado'). OMITA para listar TODAS as listas do Comandante (ex.: 'quais listas eu tenho?').",
          },
        },
        additionalProperties: false,
      },
    },
  },
];

export type ToolName =
  | "consultar_pomodoro_ativo"
  | "consultar_media_por_peso"
  | "criar_issue"
  | "agendar_bloco"
  | "criar_recorrencia"
  | "dividir_em_sub_issues"
  | "priorizar_dia"
  | "listar_issues_aba"
  | "buscar_solucao_parecida"
  | "recomendar_capacidade"
  | "consultar_vendas_loja"
  | "creditar_stardust"
  | "abrir_programa"
  | "resolver_issue_no_claude"
  | "enviar_whatsapp"
  | "adicionar_item_lista"
  | "criar_lista"
  | "marcar_item_lista"
  | "remover_item_lista"
  | "ver_lista";
