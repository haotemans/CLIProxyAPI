PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS rust_schema_version (version INTEGER PRIMARY KEY);
INSERT OR IGNORE INTO rust_schema_version VALUES (1);

CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    metadata TEXT NOT NULL,
    secret BLOB NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_accounts_codex_identity
ON accounts(json_extract(metadata, '$.codex.account_id'))
WHERE json_extract(metadata, '$.credential_kind') = 'codex_oauth';
CREATE TABLE IF NOT EXISTS credential_refresh_leases (
    account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    owner TEXT NOT NULL,
    expires_at INTEGER NOT NULL
);

-- These columns retain the legacy usage_events representation. The Rust service
-- uses a separate database by default; legacy import must be explicit.
CREATE TABLE IF NOT EXISTS usage_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts_ms INTEGER NOT NULL,
    provider TEXT NOT NULL,
    auth_file TEXT NOT NULL,
    api_key TEXT NOT NULL DEFAULT '',
    endpoint TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL DEFAULT '',
    upstream_model TEXT NOT NULL DEFAULT '',
    input_tokens INTEGER,
    output_tokens INTEGER,
    cached_tokens INTEGER,
    total_tokens INTEGER,
    upstream_cost_usd REAL NOT NULL DEFAULT 0,
    computed_cost_usd REAL NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'ok',
    latency_ms INTEGER NOT NULL DEFAULT 0,
    error_kind TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_usage_events_ts ON usage_events(ts_ms);
CREATE INDEX IF NOT EXISTS idx_usage_events_auth_file ON usage_events(auth_file);
CREATE INDEX IF NOT EXISTS idx_usage_events_provider ON usage_events(provider);
CREATE INDEX IF NOT EXISTS idx_usage_events_model ON usage_events(model);

