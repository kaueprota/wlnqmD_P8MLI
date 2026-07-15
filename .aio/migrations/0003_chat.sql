-- 0003_chat.sql — Sessões de chat persistidas (multi-chat em abas por projeto).

CREATE TABLE IF NOT EXISTS chat_sessions (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    title TEXT DEFAULT 'Nova conversa',
    thread_id TEXT NOT NULL,
    status TEXT DEFAULT 'idle',
    compressed_summary TEXT,
    pending_interrupt TEXT,
    created_at INTEGER,
    updated_at INTEGER
);

CREATE TABLE IF NOT EXISTS chat_messages (
    id TEXT PRIMARY KEY,
    session_id TEXT REFERENCES chat_sessions(id) ON DELETE CASCADE,
    role TEXT,
    content TEXT,
    node TEXT,
    tokens_in INTEGER,
    tokens_out INTEGER,
    ts INTEGER
);

CREATE INDEX IF NOT EXISTS idx_chat_messages_session ON chat_messages(session_id, ts);
CREATE INDEX IF NOT EXISTS idx_chat_sessions_project ON chat_sessions(project_id, updated_at);