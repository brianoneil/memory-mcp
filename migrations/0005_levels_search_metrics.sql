-- Who can see a memory: 'shared' (every agent), 'project', 'agent' (default) or 'session'.
-- scope_id holds the project name or session ID.
ALTER TABLE memories ADD COLUMN scope TEXT NOT NULL DEFAULT 'agent';
ALTER TABLE memories ADD COLUMN scope_id TEXT NOT NULL DEFAULT '';
-- Provenance, and facts that change: the old memory is kept but points at its replacement.
ALTER TABLE memories ADD COLUMN source TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE memories ADD COLUMN valid_from INTEGER;
ALTER TABLE memories ADD COLUMN superseded_by TEXT;
ALTER TABLE memories ADD COLUMN superseded_at INTEGER;

ALTER TABLE memories_archive ADD COLUMN scope TEXT NOT NULL DEFAULT 'agent';
ALTER TABLE memories_archive ADD COLUMN scope_id TEXT NOT NULL DEFAULT '';
ALTER TABLE memories_archive ADD COLUMN source TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE memories_archive ADD COLUMN valid_from INTEGER;
ALTER TABLE memories_archive ADD COLUMN superseded_by TEXT;
ALTER TABLE memories_archive ADD COLUMN superseded_at INTEGER;

-- 'merge' combines duplicates; 'supersede' retires sources[0] in favour of sources[1]
ALTER TABLE consolidation_proposals ADD COLUMN kind TEXT NOT NULL DEFAULT 'merge';
ALTER TABLE consolidation_proposals ADD COLUMN reason TEXT NOT NULL DEFAULT '';
ALTER TABLE consolidation_proposals ADD COLUMN scope TEXT NOT NULL DEFAULT 'agent';
ALTER TABLE consolidation_proposals ADD COLUMN scope_id TEXT NOT NULL DEFAULT '';

CREATE INDEX IF NOT EXISTS idx_memories_scope ON memories(scope, scope_id, agent_id);
CREATE INDEX IF NOT EXISTS idx_memories_superseded ON memories(superseded_by);

-- Base64 int8 vectors. The triggers guarantee a vector never outlives the text it describes.
CREATE TABLE IF NOT EXISTS memory_embeddings (
  memory_id TEXT PRIMARY KEY,
  model     TEXT NOT NULL,
  vector    TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS memories_embed_ad AFTER DELETE ON memories BEGIN
  DELETE FROM memory_embeddings WHERE memory_id = old.id;
END;

CREATE TRIGGER IF NOT EXISTS memories_embed_au AFTER UPDATE OF content, summary ON memories BEGIN
  DELETE FROM memory_embeddings WHERE memory_id = old.id;
END;

-- Rebuild full-text search with stemming, so "deploys" finds "deploy"
DROP TABLE memories_fts;
CREATE VIRTUAL TABLE memories_fts USING fts5(
  content, summary, tags,
  content=memories, content_rowid=rowid,
  tokenize='porter unicode61'
);
INSERT INTO memories_fts(memories_fts) VALUES ('rebuild');

-- One row per operation, for metrics. Pruned after 90 days.
CREATE TABLE IF NOT EXISTS events (
  id         TEXT    PRIMARY KEY,
  ts         INTEGER NOT NULL,
  op         TEXT    NOT NULL,
  agent_id   TEXT,
  ok         INTEGER NOT NULL,
  latency_ms INTEGER NOT NULL,
  detail     TEXT    NOT NULL DEFAULT '{}'
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);
CREATE INDEX IF NOT EXISTS idx_events_op ON events(op, agent_id, ts);

-- Per-agent keys. Only a hash is stored.
CREATE TABLE IF NOT EXISTS agent_keys (
  id         TEXT    PRIMARY KEY,
  agent_id   TEXT    NOT NULL,
  key_hash   TEXT    NOT NULL UNIQUE,
  can_share  INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
