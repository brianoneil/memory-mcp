-- Consolidation no longer edits memories directly. It writes proposals, which are
-- applied only on approval, and applying one archives the originals.
CREATE TABLE IF NOT EXISTS consolidation_proposals (
  id          TEXT    PRIMARY KEY,
  run_id      TEXT    NOT NULL,
  agent_id    TEXT    NOT NULL,
  sources     TEXT    NOT NULL,                   -- JSON [{id, updated_at}] as seen by the AI
  content     TEXT    NOT NULL,
  summary     TEXT    NOT NULL,
  tags        TEXT    NOT NULL DEFAULT '[]',
  importance  INTEGER NOT NULL,
  metadata    TEXT    NOT NULL DEFAULT '{}',
  memory_created_at INTEGER NOT NULL,             -- earliest created_at among the sources
  status      TEXT    NOT NULL DEFAULT 'pending', -- 'pending' | 'applied' | 'rejected' | 'stale' | 'undone'
  merged_id   TEXT,                               -- memory created when applied
  created_at  INTEGER NOT NULL,
  resolved_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_proposals_status ON consolidation_proposals(status, agent_id, created_at DESC);

CREATE TABLE IF NOT EXISTS memories_archive (
  id           TEXT    PRIMARY KEY,
  agent_id     TEXT    NOT NULL,
  content      TEXT    NOT NULL,
  summary      TEXT    NOT NULL,
  tags         TEXT    NOT NULL,
  importance   INTEGER NOT NULL,
  memory_class TEXT    NOT NULL,
  metadata     TEXT    NOT NULL,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  proposal_id  TEXT    NOT NULL,
  archived_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_archive_proposal ON memories_archive(proposal_id);

-- NULL for runs made before proposals existed
ALTER TABLE consolidation_runs ADD COLUMN proposals_created INTEGER;
