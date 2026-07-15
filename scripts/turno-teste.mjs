// ─────────────────────────────────────────────────────────────────────────────
// Teste ponta-a-ponta da ENGINE LYRA (uso de DESENVOLVIMENTO).
//
// Adaptado de scripts/agente-turno-teste.mjs do repo da Gestão: cria um USUÁRIO
// DE TESTE descartável (service role — nunca impressa), pede um turno à engine
// autenticado como ele e o APAGA no final. Nenhum dado do Comandante é tocado.
//
// A URL/anon vêm do .env da Lyra; a SERVICE ROLE vem de uma env var passada na
// hora (não fica gravada no repo da Lyra):
//   SUPABASE_SERVICE_ROLE_KEY=<...> node scripts/turno-teste.mjs [--som]
//
// A engine precisa estar no ar (npm run dev) em LYRA_URL (default :8787).
// ─────────────────────────────────────────────────────────────────────────────
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";
import { randomBytes } from "node:crypto";

const flags = new Set(process.argv.slice(2));
const LYRA_URL = process.env.LYRA_URL || "http://localhost:8787";

function lerEnvLyra() {
  const p = fileURLToPath(new URL("../.env", import.meta.url));
  const raw = readFileSync(p, "utf8");
  const pega = (k) => {
    const m = raw.match(new RegExp(`^\\s*${k}\\s*=\\s*(.+?)\\s*$`, "m"));
    return m ? m[1].trim().replace(/^["']|["']$/g, "") : "";
  };
  return { url: pega("SUPABASE_URL"), anon: pega("SUPABASE_ANON_KEY") };
}

// Service role: da env var se passada, senão do .env.local da Gestão (repo irmão)
// — conveniência de DEV para o teste rodar com um só comando. Nunca é impressa.
function lerServiceRoleDaGestao() {
  try {
    const p = fileURLToPath(new URL("../../Redlaunch Sysem gestao/.env.local", import.meta.url));
    const raw = readFileSync(p, "utf8");
    const m = raw.match(/^\s*SUPABASE_SERVICE_ROLE_KEY\s*=\s*(.+?)\s*$/m);
    return m ? m[1].trim().replace(/^["']|["']$/g, "") : "";
  } catch {
    return "";
  }
}

const env = lerEnvLyra();
const service = process.env.SUPABASE_SERVICE_ROLE_KEY || lerServiceRoleDaGestao();
if (!env.url || !env.anon) {
  console.error("✗ SUPABASE_URL/ANON ausentes no .env da Lyra.");
  process.exit(1);
}
if (!service) {
  console.error(
    "✗ Service role não encontrada. Passe SUPABASE_SERVICE_ROLE_KEY=<...> ou garanta que o\n" +
      "  .env.local da Gestão (repo irmão) tenha SUPABASE_SERVICE_ROLE_KEY."
  );
  process.exit(1);
}

const admin = createClient(env.url, service, { auth: { persistSession: false } });
const anon = createClient(env.url, env.anon, { auth: { persistSession: false } });

const EMAIL = `teste-lyra+${Date.now()}@redlaunch.local`;
const SENHA = randomBytes(18).toString("base64url");

async function chamarTurno(token, body) {
  const t0 = Date.now();
  const res = await fetch(`${LYRA_URL}/turno`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ tz: "America/Sao_Paulo", ...body }),
  });
  const ms = Date.now() - t0;
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* corpo não-JSON */
  }
  return { status: res.status, ms, json };
}

function resumo(nome, r) {
  const j = r.json ?? {};
  console.log(`\n── ${nome} → HTTP ${r.status} em ${r.ms}ms`);
  if (j.error) return console.log(`   erro: ${j.error} ${j.detalhe ?? j.codigo ?? ""}`);
  console.log(`   transcript: ${JSON.stringify(j.transcript)}`);
  console.log(`   reply:      ${JSON.stringify((j.reply ?? "").slice(0, 220))}`);
  console.log(`   tools:      ${(j.toolCalls ?? []).map((t) => t.name).join(", ") || "(nenhuma)"}`);
  console.log(`   encerrar:   ${j.encerrar}  · histórico: ${(j.history ?? []).length} msgs`);
  if (j.audioBase64) console.log(`   voz:        ${j.audioMime} (${Math.round((j.audioBase64.length * 0.75) / 1024)} KB)`);
  if (j.vozErro) console.log(`   vozErro:    ${j.vozErro}`);
}

let userId = null;
try {
  console.log(`▶ engine: ${LYRA_URL}  ·  criando usuário de teste ${EMAIL}…`);
  const { data: criado, error: eCria } = await admin.auth.admin.createUser({
    email: EMAIL,
    password: SENHA,
    email_confirm: true,
  });
  if (eCria) throw eCria;
  userId = criado.user.id;

  const { data: sess, error: eLogin } = await anon.auth.signInWithPassword({ email: EMAIL, password: SENHA });
  if (eLogin) throw eLogin;
  const token = sess.session.access_token;
  console.log("✓ autenticado (JWT do usuário de teste)");

  // 1) Texto sem voz — valida auth + contexto + loop LLM + tool (mais barato).
  resumo(
    "1. texto: 'cria uma lista de compras com leite e ovos'",
    await chamarTurno(token, { text: "cria uma lista de compras com leite e ovos", withSpeech: false })
  );

  // 2) Leitura de volta — prova que a tool escreveu e o agente narra o número certo.
  resumo(
    "2. texto: 'o que tem na minha lista de compras?'",
    await chamarTurno(token, { text: "o que tem na minha lista de compras?", withSpeech: false })
  );

  // 3) Com voz (gasta ~centavos de ElevenLabs) — só com --som.
  if (flags.has("--som")) {
    resumo(
      "3. texto (com voz): 'me dá um oi rápido'",
      await chamarTurno(token, { text: "me dá um oi rápido, bem curto", withSpeech: true })
    );
  }
} catch (e) {
  console.error("✗ teste falhou:", e?.message ?? e);
  process.exitCode = 1;
} finally {
  if (userId) {
    const { error } = await admin.auth.admin.deleteUser(userId);
    console.log(error ? `⚠ falha ao apagar usuário de teste: ${error.message}` : "\n✓ usuário de teste apagado");
  }
}
