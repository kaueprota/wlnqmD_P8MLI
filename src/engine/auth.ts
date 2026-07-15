// ─────────────────────────────────────────────────────────────────────────────
// Autenticação do turno — idêntica em espírito à Edge `agente-turno`:
// cria um cliente Supabase com o JWT do usuário no header Authorization e resolve
// a identidade via `auth.getUser()`. TODAS as leituras/escritas do turno rodam
// sob esse token → o RLS do Supabase manda (auth.uid() funciona), exatamente como
// hoje. As chaves de IA são env da ENGINE (nunca vão ao cliente).
// ─────────────────────────────────────────────────────────────────────────────
import { createClient } from "@supabase/supabase-js";
import type { DefinicaoBot } from "../nucleo/definicao.ts";

export interface Autenticado {
  supa: any;
  userId: string;
}

/**
 * Mapeia a chave lógica do projeto (def.fonteDados.supabase) para as env da
 * engine. Fase 0: só "gestao" (SUPABASE_URL/SUPABASE_ANON_KEY). Multi-projeto
 * (SaaS) é acrescentar prefixos aqui — ex.: MATRIZ_SUPABASE_URL.
 */
function credenciaisDoProjeto(chave: string): { url: string; anonKey: string } {
  const prefixo = chave === "gestao" ? "" : `${chave.toUpperCase()}_`;
  const url = process.env[`${prefixo}SUPABASE_URL`] || process.env.SUPABASE_URL;
  const anonKey = process.env[`${prefixo}SUPABASE_ANON_KEY`] || process.env.SUPABASE_ANON_KEY;
  if (!url || !anonKey) {
    throw new Error(
      `Credenciais Supabase ausentes para o projeto "${chave}" (defina SUPABASE_URL e SUPABASE_ANON_KEY no .env).`
    );
  }
  return { url, anonKey };
}

/**
 * Autentica o turno a partir do header Authorization (Bearer <jwt>). Retorna o
 * cliente já escopado + o userId, ou null se o token for inválido/ausente.
 */
export async function autenticarTurno(
  def: DefinicaoBot,
  authorization: string | undefined
): Promise<Autenticado | null> {
  const { url, anonKey } = credenciaisDoProjeto(def.fonteDados.supabase);
  const supa = createClient(url, anonKey, {
    global: { headers: { Authorization: authorization ?? "" } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const {
    data: { user },
  } = await supa.auth.getUser();
  if (!user) return null;
  return { supa, userId: user.id };
}
