-- The words a memory came from. Searched along with the memory, because a one-line fact leaves details out.
ALTER TABLE memories ADD COLUMN exchange TEXT NOT NULL DEFAULT '';
ALTER TABLE memories_archive ADD COLUMN exchange TEXT NOT NULL DEFAULT '';

-- Two small vectors made inside the worker: of the whole text, and of the fact alone (to spot similar memories)
ALTER TABLE memory_embeddings ADD COLUMN own TEXT;
ALTER TABLE memory_embeddings ADD COLUMN fact TEXT;

DROP TRIGGER memories_embed_au;
CREATE TRIGGER memories_embed_au AFTER UPDATE OF content, summary, exchange ON memories BEGIN
  DELETE FROM memory_embeddings WHERE memory_id = old.id;
END;

DROP TRIGGER memories_ai;
DROP TRIGGER memories_ad;
DROP TRIGGER memories_au;
DROP TABLE memories_fts;
CREATE VIRTUAL TABLE memories_fts USING fts5(
  content, summary, tags, exchange,
  content=memories, content_rowid=rowid,
  tokenize='porter unicode61'
);
CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, content, summary, tags, exchange)
  VALUES (new.rowid, new.content, new.summary, new.tags, new.exchange);
END;
CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, content, summary, tags, exchange)
  VALUES ('delete', old.rowid, old.content, old.summary, old.tags, old.exchange);
END;
CREATE TRIGGER memories_au AFTER UPDATE OF content, summary, tags, exchange ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, content, summary, tags, exchange)
  VALUES ('delete', old.rowid, old.content, old.summary, old.tags, old.exchange);
  INSERT INTO memories_fts(rowid, content, summary, tags, exchange)
  VALUES (new.rowid, new.content, new.summary, new.tags, new.exchange);
END;
INSERT INTO memories_fts(memories_fts) VALUES ('rebuild');
