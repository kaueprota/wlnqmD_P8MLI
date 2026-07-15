-- 0005_indexed_files.sql — Indexação incremental (Fase 2).
-- Guarda um hash (mtime+size) por arquivo indexado para pular re-embedding
-- de arquivos que não mudaram desde a última indexação.

CREATE TABLE IF NOT EXISTS indexed_files (
    path TEXT PRIMARY KEY,
    hash TEXT NOT NULL,
    indexed_at TEXT DEFAULT (datetime('now'))
);
