-- One row per memory holding the revision at which it last changed (or was deleted), so a worker can
-- keep a copy in memory and ask only "what changed since revision N?".
CREATE TABLE IF NOT EXISTS memory_changes (
  memory_id TEXT PRIMARY KEY,
  rev       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_changes_rev ON memory_changes(rev);

INSERT INTO memory_changes (memory_id, rev) SELECT id, rowid FROM memories;

CREATE TRIGGER IF NOT EXISTS changes_ai AFTER INSERT ON memories BEGIN
  INSERT OR REPLACE INTO memory_changes VALUES (new.id, (SELECT COALESCE(MAX(rev), 0) + 1 FROM memory_changes));
END;

CREATE TRIGGER IF NOT EXISTS changes_au AFTER UPDATE ON memories BEGIN
  INSERT OR REPLACE INTO memory_changes VALUES (new.id, (SELECT COALESCE(MAX(rev), 0) + 1 FROM memory_changes));
END;

CREATE TRIGGER IF NOT EXISTS changes_ad AFTER DELETE ON memories BEGIN
  INSERT OR REPLACE INTO memory_changes VALUES (old.id, (SELECT COALESCE(MAX(rev), 0) + 1 FROM memory_changes));
END;

CREATE TRIGGER IF NOT EXISTS changes_vector AFTER INSERT ON memory_embeddings BEGIN
  INSERT OR REPLACE INTO memory_changes VALUES (new.memory_id, (SELECT COALESCE(MAX(rev), 0) + 1 FROM memory_changes));
END;
