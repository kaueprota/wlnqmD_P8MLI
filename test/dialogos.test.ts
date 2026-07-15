// ─────────────────────────────────────────────────────────────────────────────
// Suíte de diálogos do secretário — o que o n8n nunca deu: testar o agente com
// confiança antes de mudar um bloco.
//
// Dois níveis:
//   1) UNITÁRIOS (sempre rodam, sem segredos): provam que os helpers portados da
//      Edge se comportam idênticos — roteamento de modelo, encerramento por voz,
//      extração de agendamento, resolução de aba.
//   2) INTEGRAÇÃO (rodam só com LYRA_URL + TEST_JWT no ambiente): mandam turnos de
//      TEXTO reais à engine e conferem que a tool esperada foi acionada.
//      Ex.:  LYRA_URL=http://localhost:8787 TEST_JWT=<jwt> npm run test:dialogos
// ─────────────────────────────────────────────────────────────────────────────
import { describe, it, expect } from "vitest";
import { escolherModelo, ehPedidoDeEncerrar, extrairAgendamento, resolverAbaPorNome } from "../src/agente/nucleo.ts";

const RAPIDO = "anthropic/claude-haiku-4.5";
const PENSANTE = "anthropic/claude-sonnet-4.6";

describe("roteamento de modelo (custo primeiro)", () => {
  it("comando simples fica no rápido", () => {
    expect(escolherModelo("cria uma issue pra revisar o contrato", RAPIDO, PENSANTE)).toBe(RAPIDO);
  });
  it("sobe pro pensante quando pede raciocínio", () => {
    expect(escolherModelo("prioriza meu dia", RAPIDO, PENSANTE)).toBe(PENSANTE);
    expect(escolherModelo("divide essa issue em subtarefas", RAPIDO, PENSANTE)).toBe(PENSANTE);
    expect(escolherModelo("faz o briefing da semana", RAPIDO, PENSANTE)).toBe(PENSANTE);
  });
});

describe("encerramento por voz", () => {
  it("reconhece despedidas", () => {
    expect(ehPedidoDeEncerrar("tchau")).toBe(true);
    expect(ehPedidoDeEncerrar("pode parar")).toBe(true);
    expect(ehPedidoDeEncerrar("chega por hoje")).toBe(true);
  });
  it("não encerra num comando normal", () => {
    expect(ehPedidoDeEncerrar("cria uma lista de compras")).toBe(false);
  });
});

describe("extração determinística de agendamento (rede de segurança)", () => {
  const hoje = new Date(2026, 6, 14); // 2026-07-14 (mês 0-based)
  it("amanhã", () => {
    expect(extrairAgendamento("marca pra amanhã às 8h", hoje).dia).toBe("2026-07-15");
  });
  it("dia do mês + duração", () => {
    const r = extrairAgendamento("reunião dia 20 que vai durar 2 horas", hoje);
    expect(r.dia).toBe("2026-07-20");
    expect(r.duracao_horas).toBe(2);
  });
  it("não confunde HORA com DURAÇÃO", () => {
    // "às 8 horas" é hora, não duração — só marcadores (durar/levar/por) contam.
    expect(extrairAgendamento("marca pra hoje às 8 horas", hoje).duracao_horas).toBeUndefined();
  });
});

describe("resolução tolerante de aba por nome", () => {
  const abas = [{ nome: "RedLaunch" }, { nome: "ApolloOS" }, { nome: "Pessoal" }];
  it("casa com variações de digitação/fala", () => {
    expect(resolverAbaPorNome("red launch", abas)?.nome).toBe("RedLaunch");
    expect(resolverAbaPorNome("apolo os", abas)?.nome).toBe("ApolloOS");
  });
  it("devolve null quando não há aba próxima", () => {
    expect(resolverAbaPorNome("financeiro", abas)).toBeNull();
  });
});

// ── Integração (opt-in por env) ──────────────────────────────────────────────
const LYRA_URL = process.env.LYRA_URL;
const TEST_JWT = process.env.TEST_JWT;

async function turnoTexto(text: string) {
  const r = await fetch(`${LYRA_URL}/turno`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${TEST_JWT}` },
    body: JSON.stringify({ text, withSpeech: false }),
  });
  if (!r.ok) throw new Error(`turno ${r.status}: ${await r.text()}`);
  return r.json() as Promise<{ reply: string; toolCalls: Array<{ name: string }> }>;
}

describe.skipIf(!LYRA_URL || !TEST_JWT)("diálogos ponta a ponta (engine viva)", () => {
  it("cria issue", async () => {
    const out = await turnoTexto("cria uma issue na aba RedLaunch pra revisar o contrato");
    expect(out.toolCalls.map((t) => t.name)).toContain("criar_issue");
  }, 30000);

  it("adiciona item na lista de compras", async () => {
    const out = await turnoTexto("põe leite na lista de compras");
    expect(out.toolCalls.map((t) => t.name)).toContain("adicionar_item_lista");
  }, 30000);

  it("consulta capacidade de uma aba", async () => {
    const out = await turnoTexto("quanta coisa tem na aba RedLaunch?");
    const nomes = out.toolCalls.map((t) => t.name);
    expect(nomes.some((n) => n === "recomendar_capacidade" || n === "listar_issues_aba")).toBe(true);
  }, 30000);
});
