import { ulid } from 'ulid';
import { insertProvisional, provisional } from './embed.js';
import { encode, pause } from './encoder.js';
import { Level, SESSION_PROJECT, canSee, findProject, onlyAuthor, projectQuery, projectSpace, reaches, sessionHandle } from './groups.js';
import { News, newsFor, noteStored, openSession, readSession } from './news.js';
import { RecallParams, RecalledMemory, browse, findSimilar, keywordSearch, search, withOlder } from './search.js';
import { redact, refuseSecrets } from './secrets.js';
import { visibleMemories } from './snapshot.js';
import { Memory, MemoryClass, MemoryRow, Scope, Source, UserError, Viewer, rowToMemory } from './types.js';

// Similar enough that the agent should decide: same fact, changed fact, or unrelated. Tuned with `npm run eval`.
export const SIMILAR_THRESHOLD = 0.6;

export interface NewMemory {
  content: string;
  summary: string;
  exchange?: string;
  tags: string[];
  importance: number;
  memory_class: MemoryClass;
  metadata: Record<string, unknown>;
  scope: Scope;
  source: Source;
  valid_from?: number;
  supersedes?: string[];
}

export interface StoreResult {
  id: string;
  stored: boolean;
  /** Can be narrower than asked for, when the session's project is not known. */
  scope: Scope;
  duplicate?: true;
  superseded?: string[];
  similar?: { id: string; summary: string; similarity: number }[];
  /** A password or key was cut out of the exchange. */
  redacted?: true;
  news?: News;
}

function levelOf(viewer: Viewer, scope: Scope): Level {
  if (!onlyAuthor(scope) && !viewer.group_id) throw new UserError('This agent is not in a share group');
  if (scope === 'project') {
    if (!viewer.project) throw new UserError('No project in this session');
    return { scope, scope_id: viewer.project, group_id: viewer.group_id };
  }
  if (scope === 'session') {
    if (!viewer.session_id) throw new UserError('No session');
    return { scope, scope_id: sessionHandle(viewer.project, viewer.session_id), group_id: viewer.group_id };
  }
  return { scope, scope_id: '', group_id: scope === 'shared' ? viewer.group_id : '' };
}

const describeLevel = (l: Level) => l.scope === 'project' ? `seen by everyone in project ${l.scope_id}`
  : l.scope === 'shared' ? 'seen by the whole group' : 'private';

function insertMemory(db: D1Database, id: string, agentId: string, at: Level, m: Omit<NewMemory, 'scope'>, now: number) {
  return db.prepare(
    `INSERT INTO memories (id, agent_id, content, summary, exchange, tags, importance, memory_class, metadata,
                           created_at, updated_at, scope, scope_id, group_id, source, valid_from)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, COALESCE((SELECT project FROM project_aliases WHERE group_id = ? AND alias = ?), ?), ?, ?, ?)`
  // The project is looked up again here, in case it is being renamed at this moment. Other levels have no alias to find
  ).bind(
    id, agentId, m.content, m.summary, m.exchange ?? '', JSON.stringify(m.tags), m.importance, m.memory_class,
    JSON.stringify(m.metadata), now, now, at.scope, at.group_id, at.scope_id, at.scope_id, at.group_id, m.source, m.valid_from ?? null
  );
}

async function getWritable(db: D1Database, viewer: Viewer, id: string, use: 'edit' | 'retire' = 'edit'): Promise<MemoryRow | null> {
  return checkWritable(viewer, await db.prepare(`SELECT * FROM memories WHERE id = ?`).bind(id).first<MemoryRow>(), use);
}

/** Anyone in the group may retire a shared fact, because that keeps its history. Rewriting or deleting one is for its author. */
function checkWritable(viewer: Viewer, row: MemoryRow | null, use: 'edit' | 'retire'): MemoryRow | null {
  // Do not reveal that a memory exists to someone who cannot see it
  if (!row || !canSee(viewer, row)) return null;
  if (use === 'edit' && !viewer.admin && row.agent_id !== viewer.agent_id) {
    throw new UserError('Only the agent that wrote this memory can edit or delete it. If it is outdated, store the new fact with this ID in "supersedes"');
  }
  return row;
}

/**
 * Saves with an instant approximate vector so the caller does not wait for the AI.
 * Run embedMissing() afterwards to replace it with the full-quality one.
 */
export async function storeMemory(db: D1Database, viewer: Viewer, given: NewMemory): Promise<StoreResult> {
  refuseSecrets(given.content, given.summary, ...given.tags, JSON.stringify(given.metadata));
  const m = { ...given, exchange: redact(given.exchange ?? '') };
  const at = levelOf(viewer, m.scope);
  const supersedes = [...new Set(m.supersedes ?? [])];

  const reading = visibleMemories(db, viewer, false, [
    db.prepare(
      `SELECT id FROM memories WHERE scope = ? AND scope_id = ? AND group_id = ? AND (agent_id = ? OR scope IN ('shared', 'project'))
         AND memory_class = ? AND superseded_by IS NULL AND lower(trim(content)) = lower(trim(?)) LIMIT 1`
    ).bind(at.scope, at.scope_id, at.group_id, viewer.agent_id, m.memory_class, m.content),
    db.prepare(`SELECT * FROM memories WHERE id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(supersedes)),
    readSession(db, viewer),
    ...(m.scope === 'project' ? [projectQuery(db, projectSpace(viewer), at.scope_id)] : []),
  ]);
  reading.catch(() => {}); // reported when awaited below
  await pause(); // so the encoding below happens while the database works
  const vector = provisional(m);
  const { memories, extra } = await reading;

  if (m.scope === 'project') {
    // Rare: the project was renamed since the session started, or the agent made the handle up
    const project = extra[3]!.results[0].name as string | null;
    if (!project) return storeMemory(db, { ...viewer, project: undefined }, { ...given, scope: 'agent' });
    if (project !== viewer.project) return storeMemory(db, { ...viewer, project }, given);
  }
  for (const id of supersedes) {
    const old = checkWritable(viewer, (extra[1]!.results as MemoryRow[]).find(r => r.id === id) ?? null, 'retire');
    if (!old) throw new UserError(`Cannot supersede ${id}: not found`);
    if (old.superseded_by) throw new UserError(`Cannot supersede ${id}: already superseded by ${old.superseded_by}`);
    if (!reaches(at, old)) {
      throw new UserError(`Cannot supersede ${id}: it is ${describeLevel(old)} and this would be ${describeLevel(at)}, so others would lose the fact. ` +
        'Use the same "about", and pass the "session" from start_session');
    }
  }
  const same = extra[0]!.results[0] as { id: string } | undefined;
  const newsBeyond = (ids: string[]) => {
    const news = newsFor(memories, extra[2]!.results[0], [...ids, ...supersedes]);
    return news ? { news } : {};
  };
  if (same && supersedes.length === 0) return { id: same.id, stored: false, duplicate: true, scope: at.scope, ...newsBeyond([same.id]) };

  const similar = vector && m.memory_class === 'long_term'
    ? findSimilar(memories, vector.own, old => !supersedes.includes(old.id) &&
        reaches(at, { ...old, group_id: onlyAuthor(old.scope) ? '' : viewer.group_id }), SIMILAR_THRESHOLD)
    : [];

  const id = ulid();
  const now = Date.now();
  await db.batch([
    insertMemory(db, id, viewer.agent_id, at, m, now),
    ...(vector ? [insertProvisional(db, id, vector)] : []),
    ...supersedes.map(old =>
      db.prepare(`UPDATE memories SET superseded_by = ?, superseded_at = ? WHERE id = ? AND superseded_by IS NULL`)
        .bind(id, now, old)),
    ...(viewer.session_id ? [noteStored(db, viewer, id)] : []),
  ]);
  return {
    id, stored: true, scope: at.scope,
    ...(supersedes.length ? { superseded: supersedes } : {}),
    ...(similar.length ? { similar } : {}),
    ...(m.exchange !== (given.exchange ?? '') ? { redacted: true } : {}),
    ...newsBeyond(similar.map(s => s.id)),
  };
}

export async function supersedeMemory(db: D1Database, viewer: Viewer, oldId: string, newId: string): Promise<void> {
  if (oldId === newId) throw new UserError('A memory cannot supersede itself');
  const [old, next] = [await getWritable(db, viewer, oldId, 'retire'), await getMemory(db, viewer, newId)];
  if (!old || !next) throw new UserError('Not found');
  if (old.superseded_by) throw new UserError(`Already superseded by ${old.superseded_by}`);
  if (next.superseded_by) throw new UserError(`${newId} is itself outdated; use ${next.superseded_by}`);
  // Otherwise agents who can see the old fact would lose it without seeing its replacement
  if (!reaches(next, old)) {
    throw new UserError(`The replacement is ${describeLevel(next)} but the old memory is ${describeLevel(old)}, so others would lose the fact`);
  }
  await db
    .prepare(`UPDATE memories SET superseded_by = ?, superseded_at = ? WHERE id = ? AND superseded_by IS NULL`)
    .bind(newId, Date.now(), oldId)
    .run();
}

/** Swap in the new working state in one transaction. Each session has its own slot. */
export async function replaceWorkingState(
  db: D1Database, viewer: Viewer,
  m: Omit<NewMemory, 'memory_class' | 'scope' | 'source' | 'supersedes' | 'valid_from'>
): Promise<{ id: string; replaced: number }> {
  refuseSecrets(m.content, m.summary, ...m.tags, JSON.stringify(m.metadata));
  const project = viewer.project && (await findProject(db, projectSpace(viewer), viewer.project));
  const at = levelOf({ ...viewer, project: project || undefined }, viewer.session_id ? 'session' : 'agent');
  const vector = provisional(m);
  const id = ulid();
  const [removed] = await db.batch<{ id: string }>([
    db.prepare(
      `DELETE FROM memories WHERE agent_id = ? AND memory_class = 'working_state' AND scope = ? AND scope_id = ? RETURNING id`
    ).bind(viewer.agent_id, at.scope, at.scope_id),
    insertMemory(db, id, viewer.agent_id, at, { ...m, memory_class: 'working_state', source: 'observed' }, Date.now()),
    ...(vector ? [insertProvisional(db, id, vector)] : []),
  ]);
  return { id, replaced: removed!.results.length };
}

/** Another agent's full notes on what it is doing, so that work can be handed over. Only within the project, and only current ones exist. */
async function sharesNotes(db: D1Database, v: Viewer, row: MemoryRow): Promise<boolean> {
  if (row.scope !== 'session' || row.memory_class !== 'working_state' || !row.group_id || row.group_id !== v.group_id || !v.project) return false;
  const project = await findProject(db, v.group_id, v.project);
  return project !== undefined && row.scope_id.startsWith(`${project}:`);
}

export async function getMemory(
  db: D1Database, viewer: Viewer, id: string
): Promise<(Memory & { supersedes?: { id: string; summary: string }[] }) | null> {
  const row = await db.prepare(`SELECT * FROM memories WHERE id = ?`).bind(id).first<MemoryRow>();
  if (!row || !(canSee(viewer, row) || (await sharesNotes(db, viewer, row)))) return null;
  const { results } = await db
    .prepare(`SELECT id, summary, agent_id, scope, group_id FROM memories WHERE superseded_by = ? ORDER BY created_at DESC`)
    .bind(id)
    .all<Pick<MemoryRow, 'id' | 'summary' | 'agent_id' | 'scope' | 'group_id'>>();
  // A group fact may have replaced a private one, which stays private
  const replaced = results.filter(r => canSee(viewer, r)).map(r => ({ id: r.id, summary: r.summary }));
  return { ...rowToMemory(row), ...(replaced.length ? { supersedes: replaced } : {}) };
}

export async function updateMemory(
  db: D1Database, viewer: Viewer, id: string,
  patch: Partial<Pick<Memory, 'content' | 'summary' | 'exchange' | 'tags' | 'importance' | 'metadata'>>
): Promise<boolean> {
  refuseSecrets(patch.content, patch.summary, ...(patch.tags ?? []), JSON.stringify(patch.metadata ?? {}));
  const row = await getWritable(db, viewer, id);
  if (!row) return false;
  const old = rowToMemory(row);
  const next = {
    content: patch.content ?? old.content,
    summary: patch.summary ?? old.summary,
    exchange: patch.exchange === undefined ? old.exchange : redact(patch.exchange),
    tags: patch.tags ?? old.tags,
    importance: patch.importance ?? old.importance,
    metadata: patch.metadata ?? old.metadata,
  };
  const vector = provisional(next);
  await db.batch([
    db.prepare(`UPDATE memories SET content=?, summary=?, exchange=?, tags=?, importance=?, metadata=?, updated_at=? WHERE id=?`)
      .bind(next.content, next.summary, next.exchange, JSON.stringify(next.tags), next.importance, JSON.stringify(next.metadata), Date.now(), id),
    ...(vector ? [insertProvisional(db, id, vector)] : []),
  ]);
  return true;
}

/**
 * What it had replaced becomes current again, or is passed on to whatever replaced this one. Otherwise storing a
 * replacement and deleting it would erase someone else's memory.
 */
export async function deleteMemory(
  db: D1Database, viewer: Viewer, id: string
): Promise<{ current_again: { id: string; summary: string }[] } | null> {
  const row = await getWritable(db, viewer, id);
  if (!row) return null;
  const [passedOn] = await db.batch<Pick<MemoryRow, 'id' | 'summary' | 'agent_id' | 'scope' | 'group_id'>>([
    db.prepare(
      `UPDATE memories SET (superseded_by, superseded_at) = (SELECT superseded_by, superseded_at FROM memories WHERE id = ?1)
       WHERE superseded_by = ?1 RETURNING id, summary, agent_id, scope, group_id`
    ).bind(id),
    db.prepare(`DELETE FROM memories WHERE id = ?`).bind(id),
  ]);
  return {
    current_again: row.superseded_by ? [] : passedOn!.results.filter(m => canSee(viewer, m)).map(m => ({ id: m.id, summary: m.summary })),
  };
}

export interface SessionContext {
  working_state: (RecalledMemory & { content: string; minutes_ago: number })[];
  essentials: RecalledMemory[];
  /** Important memories that did not fit in essentials. */
  essentials_left_out?: number;
  relevant: RecalledMemory[];
  /** What other agents in the group are doing in this project. get_memory returns their full notes. */
  also_working?: { id: string; agent_id: string; summary: string; minutes_ago: number }[];
}

// How many important memories each level may load, so a busy project cannot push out what is known about the user
const ESSENTIALS_PER_LEVEL = 8;
const ALSO_WORKING_MS = 24 * 3_600_000;
const WORKING_STATE_MS = 30 * 24 * 3_600_000;

/** Everything an agent needs to start: where it left off, what always matters, and what bears on this task. */
export async function startSession(db: D1Database, viewer: Viewer, task?: string): Promise<SessionContext> {
  const query = task?.trim();
  const now = Date.now(); // before reading, so nothing stored meanwhile is missed
  const relevantTo: RecallParams = { viewer, query, memory_class: 'long_term', limit: 8 };
  const reading = visibleMemories(db, viewer, false, [
    // Deliberately includes this agent's other sessions in the project, so a new session can pick up the last one
    db.prepare(
      `SELECT * FROM memories WHERE agent_id = ?1 AND memory_class = 'working_state'
         AND updated_at > ?3 AND (?2 = '' OR scope = 'agent' OR ${SESSION_PROJECT} = ?2 OR instr(scope_id, ':') = 0)
       ORDER BY updated_at DESC LIMIT 3`
    ).bind(viewer.agent_id, viewer.project ?? '', Date.now() - WORKING_STATE_MS),
    db.prepare(
      `SELECT id, agent_id, summary, updated_at FROM memories
       WHERE group_id = ? AND group_id <> '' AND scope = 'session' AND ${SESSION_PROJECT} = ? AND agent_id <> ?
         AND memory_class = 'working_state' AND updated_at > ? ORDER BY updated_at DESC LIMIT 10`
    ).bind(viewer.group_id, viewer.project ?? '', viewer.agent_id, Date.now() - ALSO_WORKING_MS),
    openSession(db, viewer, now),
    ...(query ? [keywordSearch(db, relevantTo, query)] : []),
  ]);
  reading.catch(() => {}); // reported when awaited below
  if (query) await pause(); // so the encoding below happens while the database works
  const encoded = query ? encode(query, 'query') : null;
  const { memories, extra } = await reading;
  const relevant = query
    ? search(memories, relevantTo, query, encoded, await withOlder(db, memories, extra[3]!.results)).results : [];
  const seen = new Set(relevant.map(r => r.id));
  const loaded: Partial<Record<Scope, number>> = {};
  const important = browse(memories, { viewer, memory_class: 'long_term', min_importance: 4, limit: memories.size }).filter(r => !seen.has(r.id));
  const essentials = important.filter(r => (loaded[r.scope] = (loaded[r.scope] ?? 0) + 1) <= ESSENTIALS_PER_LEVEL);
  const minutesAgo = (r: { updated_at: number }) => Math.floor((Date.now() - r.updated_at) / 60_000);
  const others = extra[1]!.results as Pick<MemoryRow, 'id' | 'agent_id' | 'summary' | 'updated_at'>[];
  return {
    working_state: (extra[0]!.results as MemoryRow[]).map(r => ({
      id: r.id, agent_id: r.agent_id, summary: r.summary, content: r.content, tags: JSON.parse(r.tags) as string[],
      importance: r.importance, memory_class: r.memory_class, scope: r.scope,
      ...(r.scope_id ? { scope_id: r.scope_id } : {}), source: r.source, created_at: r.created_at,
      minutes_ago: minutesAgo(r),
    })),
    essentials,
    ...(important.length > essentials.length ? { essentials_left_out: important.length - essentials.length } : {}),
    relevant,
    ...(others.length ? {
      also_working: others.map(o => ({ id: o.id, agent_id: o.agent_id, summary: o.summary, minutes_ago: minutesAgo(o) })),
    } : {}),
  };
}

export async function listAgents(db: D1Database): Promise<{ agent_id: string; count: number; working_state_count: number }[]> {
  const { results } = await db
    .prepare(
      `SELECT agent_id, COUNT(*) as count, SUM(memory_class = 'working_state') as working_state_count
       FROM memories GROUP BY agent_id ORDER BY count DESC`
    )
    .all<{ agent_id: string; count: number; working_state_count: number }>();
  return results;
}
