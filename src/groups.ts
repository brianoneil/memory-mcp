import { ulid } from 'ulid';
import { MemoryRow, Scope, UserError, Viewer } from './types.js';

// ── Session handles ──
// start_session returns "<project>:<random>" and agents pass it back on later calls, so they name their project once.
// It is readable on purpose: the group comes from the key, so a made-up handle reaches nothing the agent could not open anyway.

const NO_PROJECT = 'no-project';
const HANDLE = /^([\p{L}\p{N}][\p{L}\p{N}._-]*):([a-z0-9]{6})$/u;

export const sessionHandle = (project: string | undefined, sessionId: string) => `${project ?? NO_PROJECT}:${sessionId}`;

export function newSessionId(): string {
  return [...crypto.getRandomValues(new Uint8Array(6))].map(b => (b % 36).toString(36)).join('');
}

/** Agents sometimes pass an ID of their own here. That says nothing about the project, so it counts as no handle. */
export function readHandle(handle?: string): { project?: string; session_id?: string } {
  const [, project, session_id] = handle?.trim().match(HANDLE) ?? [];
  if (!session_id) return {};
  return { session_id, ...(project !== NO_PROJECT ? { project } : {}) };
}

// ── Levels ──

/** Where a memory sits: together these decide who can see it. */
export type Level = Pick<MemoryRow, 'scope' | 'scope_id' | 'group_id'>;

export const onlyAuthor = (scope: Scope) => scope === 'agent' || scope === 'session';

/** Whether everyone who could see the old memory can see the new one. If not, replacing it would lose the fact for them. */
export function reaches(next: Level, old: Level): boolean {
  if (onlyAuthor(old.scope)) return old.scope === 'session' || next.scope !== 'session';
  if (next.group_id !== old.group_id) return false;
  return next.scope === 'shared' || (next.scope === 'project' && old.scope === 'project' && next.scope_id === old.scope_id);
}

// ── Projects ──

/** Projects belong to a group. An agent in none has its own, so it cannot find out what others call theirs. */
export const projectSpace = (v: Viewer) => v.group_id || `agent:${v.agent_id}`;

const cleanName = (s: string) =>
  s.normalize('NFC').toLowerCase().replace(/\.git$/, '').replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^[-._]+|[-.]+$/g, '').slice(0, 80);

const WORKTREE_NAME = /^t3-[0-9a-f]{8}-[0-9a-f]{8,}$/;
const NOT_A_PROJECT = /^(\/|([a-z]:)?\/(Users|home)(\/[^/]+(\/(Desktop|Documents|Downloads))?)?|[a-z]:|\/root|(\/private)?\/tmp|~)$/i;

/**
 * Which repository an agent means, however it says it. Every worktree and clone of a repository must give the same answer.
 * `key` is 'owner/repo' for a git remote. The host is left out, because SSH aliases make it differ between machines.
 */
export function readWorkspace(raw: string): { key: string; name: string } | null {
  const text = raw.trim().replace(/\\/g, '/').replace(/^file:\/\//, '').replace(/\/+$/, '');
  const remote = (text.match(/^[a-z][a-z0-9+.-]*:\/\/[^/]+\/(.+)$/i) // https://host/owner/repo
    ?? text.match(/^[^/@\s]+@[^/:\s]+:(.+)$/)                       // git@host:owner/repo
    ?? text.match(/^[^/:\s]{2,}:([^/\s][^\s]*\/.+)$/))?.[1];          // ssh-alias:owner/repo
  if (remote) {
    const parts = remote.replace(/[?#].*$/, '').split('/').map(cleanName).filter(Boolean);
    const name = parts.at(-1);
    return name && name !== NO_PROJECT ? { key: parts.length > 1 ? parts.join('/') : `/${name}`, name } : null;
  }
  const folder = text
    .replace(/\/\.git(\/.*)?$/, '')
    .replace(/\/\.claude\/worktrees\/.*$/, '')
    .replace(/^.*\/\.t3\/worktrees\/([^/]+)(\/.*)?$/, '$1');
  if (NOT_A_PROJECT.test(folder)) return null;
  const name = cleanName(folder.split('/').at(-1) ?? '');
  return !name || name === NO_PROJECT || WORKTREE_NAME.test(name) ? null : { key: name, name };
}

/** The current name of a project, following renames. Null if the group has no such project. */
export function projectQuery(db: D1Database, groupId: string, name: string): D1PreparedStatement {
  return db.prepare(
    `SELECT COALESCE((SELECT project FROM project_aliases WHERE group_id = ?1 AND alias = ?2),
                     (SELECT name FROM projects WHERE group_id = ?1 AND name = ?2)) AS name`
  ).bind(groupId, name);
}

export async function findProject(db: D1Database, groupId: string, name: string): Promise<string | undefined> {
  return (await projectQuery(db, groupId, name).first<{ name: string | null }>())?.name ?? undefined;
}

/** Finds the project a workspace belongs to, creating it on first sight. */
export async function openProject(db: D1Database, groupId: string, workspace: string): Promise<string | undefined> {
  const place = readWorkspace(workspace);
  if (!place) return undefined;
  const known = await findProject(db, groupId, place.key);
  if (known) return known;

  const isRemote = place.key.includes('/');
  const longName = cleanName(place.key.replace(/\//g, '-'));
  for (let attempt = 0; attempt < 10; attempt++) {
    const wanted = attempt === 0 ? place.name : attempt === 1 ? longName : `${longName}-${attempt}`;
    const name = (await findProject(db, groupId, wanted)) ?? wanted;
    // Someone else's repository may have the same name. A project without a remote on record is the same one, seen as a folder.
    // Checked in the same statement that claims the name, because another agent may be opening one at this moment.
    const free = isRemote ? `NOT EXISTS (SELECT 1 FROM project_aliases WHERE group_id = ?1 AND project = ?3 AND instr(alias, '/') > 0)` : '1';
    const [, , opened] = await db.batch<{ project: string }>([
      db.prepare(`INSERT OR IGNORE INTO project_aliases (group_id, alias, project) SELECT ?1, ?2, ?3 WHERE ${free}`).bind(groupId, place.key, name),
      db.prepare(
        `INSERT OR IGNORE INTO projects (group_id, name, created_at)
         SELECT group_id, project, ? FROM project_aliases WHERE group_id = ? AND alias = ?`
      ).bind(Date.now(), groupId, place.key),
      db.prepare(`SELECT project FROM project_aliases WHERE group_id = ? AND alias = ?`).bind(groupId, place.key),
    ]);
    if (opened!.results[0]) return opened!.results[0].project;
  }
  return undefined;
}

/**
 * Renaming to a name already in use merges the two, which cannot be undone, so that has to be asked for.
 * The old name keeps working, including in sessions already open.
 */
export async function renameProject(
  db: D1Database, groupId: string, from: string, to: string, merge = false
): Promise<{ name: string; needs_merge?: true }> {
  const name = cleanName(to);
  if (!name || name === NO_PROJECT) throw new UserError('A project name needs letters or digits');
  const exists = await db.prepare(`SELECT 1 FROM projects WHERE group_id = ? AND name = ?`).bind(groupId, from).first();
  if (!exists) throw new UserError(`No project called "${from}" in this group`);
  if (name === from) return { name };
  // Sessions still open under a former name would silently switch project
  const owner = await findProject(db, groupId, name);
  if (owner && owner !== name && owner !== from) throw new UserError(`"${name}" is a former name of "${owner}". Choose another`);
  if (owner === name && !merge) return { name, needs_merge: true };
  const move = (table: string) => db.prepare(
    // Rows already under the new name are rewritten too: that puts them in the change log, so copies held in memory pick them up
    `UPDATE ${table} SET scope_id = ? WHERE group_id = ? AND scope = 'project' AND scope_id IN (?, ?)`
  ).bind(name, groupId, from, name);
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO projects (group_id, name, created_at) VALUES (?, ?, ?)`).bind(groupId, name, Date.now()),
    db.prepare(`DELETE FROM projects WHERE group_id = ? AND name = ?`).bind(groupId, from),
    db.prepare(`UPDATE project_aliases SET project = ? WHERE group_id = ? AND project = ?`).bind(name, groupId, from),
    db.prepare(`INSERT OR REPLACE INTO project_aliases (group_id, alias, project) VALUES (?1, ?2, ?3), (?1, ?3, ?3)`).bind(groupId, from, name),
    move('memories'), move('memories_archive'), move('consolidation_proposals'),
    db.prepare(
      `UPDATE memories SET scope_id = ? || substr(scope_id, instr(scope_id, ':'))
       WHERE group_id = ? AND scope = 'session' AND ${SESSION_PROJECT} = ?`
    ).bind(name, groupId, from),
  ]);
  return { name };
}

/** The project part of a session-level memory's scope_id. */
export const SESSION_PROJECT = `substr(scope_id, 1, instr(scope_id, ':') - 1)`;

// ── Groups ──

export async function groupOf(db: D1Database, agentId: string): Promise<string> {
  return (await db.prepare(`SELECT group_id FROM group_members WHERE agent_id = ?`).bind(agentId).first<{ group_id: string }>())?.group_id ?? '';
}

export async function requireGroup(db: D1Database, id: string): Promise<void> {
  if (!(await db.prepare(`SELECT 1 FROM share_groups WHERE id = ?`).bind(id).first())) throw new UserError('No group with that id');
}

export async function listGroups(db: D1Database) {
  const [groups, agents, projects] = await db.batch<any>([
    db.prepare(
      `SELECT g.id, g.name, (SELECT COUNT(*) FROM memories m WHERE m.group_id = g.id AND m.scope = 'shared' AND m.superseded_by IS NULL) AS memories
       FROM share_groups g ORDER BY g.created_at`
    ),
    db.prepare(
      `SELECT a.agent_id, g.group_id FROM (SELECT agent_id FROM agent_keys WHERE revoked_at IS NULL UNION SELECT agent_id FROM group_members) a
       LEFT JOIN group_members g ON g.agent_id = a.agent_id ORDER BY a.agent_id`
    ),
    db.prepare(
      `SELECT p.group_id, p.name, (SELECT COUNT(*) FROM memories m WHERE m.group_id = p.group_id AND m.scope = 'project'
                                     AND m.scope_id = p.name AND m.superseded_by IS NULL) AS memories,
              (SELECT json_group_array(alias) FROM project_aliases a WHERE a.group_id = p.group_id AND a.project = p.name AND a.alias <> p.name) AS aliases
       FROM projects p WHERE p.group_id <> '' ORDER BY p.name`
    ),
  ]);
  return {
    groups: groups!.results.map((g: any) => ({
      ...g,
      agents: agents!.results.filter((a: any) => a.group_id === g.id).map((a: any) => a.agent_id),
      projects: projects!.results.filter((p: any) => p.group_id === g.id)
        .map((p: any) => ({ name: p.name, memories: p.memories, aliases: JSON.parse(p.aliases) })),
    })),
    agents: agents!.results as { agent_id: string; group_id: string | null }[],
  };
}

function groupName(name: unknown): string {
  if (typeof name !== 'string' || !name.trim()) throw new UserError('A group needs a name');
  return name.trim().slice(0, 100);
}

async function checkNameFree(db: D1Database, name: string, exceptId = ''): Promise<void> {
  const taken = await db.prepare(`SELECT 1 FROM share_groups WHERE name = ? AND id <> ?`).bind(name, exceptId).first();
  if (taken) throw new UserError(`There is already a group called "${name}"`);
}

export async function createGroup(db: D1Database, rawName: unknown) {
  const name = groupName(rawName);
  await checkNameFree(db, name);
  const id = ulid();
  await db.prepare(`INSERT INTO share_groups (id, name, created_at) VALUES (?, ?, ?)`).bind(id, name, Date.now()).run();
  return { id, name };
}

export async function renameGroup(db: D1Database, id: string, rawName: unknown) {
  const name = groupName(rawName);
  await requireGroup(db, id);
  await checkNameFree(db, name, id);
  await db.prepare(`UPDATE share_groups SET name = ? WHERE id = ?`).bind(name, id).run();
  return { id, name };
}

/** Only an empty group can go, so deleting one never deletes or strands a memory. */
export async function deleteGroup(db: D1Database, id: string): Promise<void> {
  await requireGroup(db, id);
  const used = `EXISTS (SELECT 1 FROM group_members WHERE group_id = ?1) OR EXISTS (SELECT 1 FROM memories WHERE group_id = ?1)
    OR EXISTS (SELECT 1 FROM memories_archive WHERE group_id = ?1)`;
  const r = await db.prepare(`DELETE FROM share_groups WHERE id = ?1 AND NOT (${used})`).bind(id).run();
  if (!r.meta.changes) throw new UserError('Move its agents and memories out first. Memories kept so that a merge can be undone count too');
  await db.batch(['projects', 'project_aliases'].map(t => db.prepare(`DELETE FROM ${t} WHERE group_id = ?`).bind(id)));
}

/** Takes effect on the agent's next request. What it already shared stays with the old group. */
export async function setGroup(db: D1Database, agentId: string, groupId: string | null): Promise<void> {
  if (groupId) await requireGroup(db, groupId);
  await db.batch([
    groupId
      ? db.prepare(`INSERT OR REPLACE INTO group_members (agent_id, group_id) VALUES (?, ?)`).bind(agentId, groupId)
      : db.prepare(`DELETE FROM group_members WHERE agent_id = ?`).bind(agentId),
    // Neither group sees what it was doing until now. The next update_working_state shares again
    db.prepare(`UPDATE memories SET group_id = '' WHERE agent_id = ? AND scope = 'session'`).bind(agentId),
  ]);
}

/** For new keys: an agent already in a group stays there, and a group deleted meanwhile is ignored. */
export async function joinGroup(db: D1Database, agentId: string, groupId: string): Promise<void> {
  await db.prepare(`INSERT OR IGNORE INTO group_members (agent_id, group_id) SELECT ?, id FROM share_groups WHERE id = ?`)
    .bind(agentId, groupId).run();
}

/** Changes who can see a memory, from the dashboard. */
export async function moveMemory(db: D1Database, id: string, to: { scope?: unknown; project?: unknown }): Promise<void> {
  const row = await db.prepare(`SELECT * FROM memories WHERE id = ?`).bind(id).first<MemoryRow>();
  if (!row) throw new UserError('Not found');
  if (row.memory_class !== 'long_term') throw new UserError('Working state stays with its session');
  if (to.scope !== 'shared' && to.scope !== 'project' && to.scope !== 'agent') throw new UserError('scope must be shared, project or agent');
  let groupId = '', scopeId = '';
  if (to.scope !== 'agent') {
    groupId = row.group_id || (await groupOf(db, row.agent_id));
    if (!groupId) throw new UserError(`${row.agent_id} is not in a group`);
  }
  if (to.scope === 'project') {
    const project = typeof to.project === 'string' ? await findProject(db, groupId, to.project) : undefined;
    if (!project) throw new UserError('Choose one of the group\'s projects');
    scopeId = project;
  }
  // The new updated_at retires suggestions made while it was at the old level
  const level: Level = { scope: to.scope, scope_id: scopeId, group_id: groupId };
  const { results: replaced } = await db.prepare(`SELECT * FROM memories WHERE superseded_by = ?`).bind(id).all<MemoryRow>();
  await db.batch([
    db.prepare(`UPDATE memories SET scope = ?, scope_id = ?, group_id = ?, updated_at = ? WHERE id = ?`)
      .bind(level.scope, level.scope_id, level.group_id, Date.now(), id),
    // What it replaced comes back for those who can no longer see it
    ...replaced.filter(old => !reaches(level, old)).map(old => restore(db, old.id)),
  ]);
}

/** Makes an outdated memory current again. */
export const restore = (db: D1Database, id: string) =>
  db.prepare(`UPDATE memories SET superseded_by = NULL, superseded_at = NULL WHERE id = ? AND superseded_by IS NOT NULL`).bind(id);

/** Whether this viewer may open a memory by its ID. Within a group, projects keep results relevant; they are not secret. */
export function canSee(v: Viewer, m: Pick<MemoryRow, 'agent_id' | 'scope' | 'group_id'>): boolean {
  if (v.admin) return true;
  if (m.scope === 'agent' || m.scope === 'session') return m.agent_id === v.agent_id;
  return m.group_id !== '' && m.group_id === v.group_id;
}
