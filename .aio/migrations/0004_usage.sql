-- 0004_usage.sql — Consumo de tokens por LLM e processo (Fase 7).
-- Tabela preenchida pelo runner ao fechar cada nó.

CREATE TABLE IF NOT EXISTS token_usage (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    session_id TEXT,
    thread_id TEXT,
    node TEXT NOT NULL,
    task_id TEXT,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    tokens_in INTEGER DEFAULT 0,
    tokens_out INTEGER DEFAULT 0,
    tokens_thinking INTEGER DEFAULT 0,
    cost_usd REAL DEFAULT 0,
    ts INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_token_usage_project_ts ON token_usage(project_id, ts);
CREATE INDEX IF NOT EXISTS idx_token_usage_project_node ON token_usage(project_id, node);
CREATE INDEX IF NOT EXISTS idx_token_usage_project_model ON token_usage(project_id, model);