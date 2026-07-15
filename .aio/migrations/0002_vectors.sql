-- 0002_vectors.sql — Tabelas auxiliares do vector store (sqlite-vec).
-- As virtual tables (vec0) são criadas dinamicamente por dim no VectorStore.

CREATE TABLE IF NOT EXISTS vec_fragment_ids (
    rowid INTEGER PRIMARY KEY AUTOINCREMENT,
    frag_id TEXT UNIQUE,
    dim INTEGER NOT NULL,
    created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS vec_meta (
    key TEXT PRIMARY KEY,
    value TEXT
);

CREATE INDEX IF NOT EXISTS idx_vec_frag_ids_frag ON vec_fragment_ids(frag_id);