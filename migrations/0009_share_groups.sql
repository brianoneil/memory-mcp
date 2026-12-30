-- Agents in a share group see each other's 'shared' and 'project' memories. An agent is in at most one.
CREATE TABLE IF NOT EXISTS share_groups (
  id         TEXT    PRIMARY KEY,
  name       TEXT    NOT NULL UNIQUE COLLATE NOCASE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS group_members (
  agent_id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL
);

-- Projects are separate inside a group. Agents outside any group use group_id ''.
CREATE TABLE IF NOT EXISTS projects (
  group_id   TEXT    NOT NULL,
  name       TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (group_id, name)
);
-- Everything agents call a project: 'owner/repo' from a git remote, a folder name, or a name it used to have.
CREATE TABLE IF NOT EXISTS project_aliases (
  group_id TEXT NOT NULL,
  alias    TEXT NOT NULL,
  project  TEXT NOT NULL,
  PRIMARY KEY (group_id, alias)
);

-- Open conversations: which facts each was told about, and which it stored itself, so that it hears only of new ones.
CREATE TABLE IF NOT EXISTS sessions (
  id         TEXT    PRIMARY KEY,
  agent_id   TEXT    NOT NULL,
  started_at INTEGER NOT NULL,
  told_up_to INTEGER NOT NULL,
  stored     TEXT    NOT NULL DEFAULT '[]'
);

ALTER TABLE memories ADD COLUMN group_id TEXT NOT NULL DEFAULT '';
ALTER TABLE memories_archive ADD COLUMN group_id TEXT NOT NULL DEFAULT '';
ALTER TABLE consolidation_proposals ADD COLUMN group_id TEXT NOT NULL DEFAULT '';
ALTER TABLE oauth_codes ADD COLUMN group_id TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_memories_group ON memories(group_id, scope, scope_id);

-- Until now everyone could read shared memories, so everyone starts out in one group: each agent with a key, and each author.
-- agent_keys.can_share and oauth_codes.can_share are no longer used.
INSERT INTO group_members (agent_id, group_id)
  SELECT agent_id, 'default' FROM agent_keys WHERE revoked_at IS NULL
  UNION SELECT agent_id, 'default' FROM memories;
INSERT INTO share_groups (id, name, created_at)
  SELECT 'default', 'All agents', unixepoch() * 1000 WHERE EXISTS (SELECT 1 FROM group_members);
-- Project names used to be free text. Session handles need the plain form.
UPDATE memories SET group_id = 'default', scope_id = lower(replace(replace(trim(scope_id), ' ', '-'), '/', '-')) WHERE scope IN ('shared', 'project');
UPDATE memories_archive SET group_id = 'default', scope_id = lower(replace(replace(trim(scope_id), ' ', '-'), '/', '-')) WHERE scope IN ('shared', 'project');
UPDATE consolidation_proposals SET group_id = 'default', scope_id = lower(replace(replace(trim(scope_id), ' ', '-'), '/', '-')) WHERE scope IN ('shared', 'project');
INSERT INTO projects (group_id, name, created_at)
  SELECT DISTINCT 'default', scope_id, unixepoch() * 1000 FROM memories WHERE scope = 'project';

-- The worker is deployed after this runs, and may be rolled back. The old one does not know about groups, so what it shares is filed here.
CREATE TRIGGER memories_group AFTER INSERT ON memories WHEN new.scope IN ('shared', 'project') AND new.group_id = '' BEGIN
  UPDATE memories SET group_id = COALESCE((SELECT group_id FROM group_members WHERE agent_id = new.agent_id), '') WHERE id = new.id;
  INSERT OR IGNORE INTO projects (group_id, name, created_at)
    SELECT group_id, new.scope_id, new.created_at FROM group_members WHERE agent_id = new.agent_id AND new.scope = 'project';
END;
