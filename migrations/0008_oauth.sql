-- Clients registered through dynamic client registration (RFC 7591).
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id     TEXT    PRIMARY KEY,
  client_name   TEXT    NOT NULL,
  redirect_uris TEXT    NOT NULL,
  created_at    INTEGER NOT NULL,
  last_used_at  INTEGER
);

-- Short-lived authorization codes. Only a hash is stored.
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash      TEXT    PRIMARY KEY,
  client_id      TEXT    NOT NULL,
  redirect_uri   TEXT    NOT NULL,
  code_challenge TEXT    NOT NULL,
  agent_id       TEXT    NOT NULL,
  can_share      INTEGER NOT NULL DEFAULT 0,
  resource       TEXT,
  expires_at     INTEGER NOT NULL,
  used_at        INTEGER
);

-- One-hour access tokens. Only a hash is stored. The refresh token is the agent_keys row itself,
-- so revoking the key in the dashboard stops both refreshes and any token it issued.
CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash TEXT    PRIMARY KEY,
  key_id     TEXT    NOT NULL,
  client_id  TEXT    NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_tokens_key ON oauth_tokens(key_id);

-- 'manual' keys are copied from the dashboard; 'oauth' rows are refresh tokens for a client.
ALTER TABLE agent_keys ADD COLUMN kind TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE agent_keys ADD COLUMN client_id TEXT;
