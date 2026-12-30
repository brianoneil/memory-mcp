import { ulid } from 'ulid';
import { insertProvisional, provisional } from './embed.js';
import { encode, pause } from './encoder.js';
import { RecallParams, RecalledMemory, browse, findSimilar, keywordSearch, search, withOlder } from './search.js';
import { visibleMemories } from './snapshot.js';
import { Memory, MemoryClass, MemoryRow, Scope, Source, UserError, Viewer, rowToMemory } from './types.js';

// Similar enough that the agent should decide: same fact, changed fact, or unrelated. Tuned with `npm run eval`.
export const SIMILAR_THRESHOLD = 0.6;

// How widely each level is seen, narrowest first
const REACH: Record<Scope, number> = { session: 0, agent: 1, project: 2, shared: 3 };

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
  duplicate?: true;
  superseded?: string[];
  similar?: { id: string; summary: string; similarity: number }[];
}

function resolveScope(viewer: Viewer, scope: Scope): string {
  if ((scope === 'shared' || scope === 'project') && !viewer.can_share) {
    throw new UserError(`This key cannot write ${scope} memories. Use scope "agent", or ask for a key with sharing enabled.`);
  }
  if (scope === 'project') {
    if (!viewer.project) throw new UserError('scope "project" needs a project');
    return viewer.project;
  }
  if (scope === 'session') {
    if (!viewer.session_id) throw new UserError('scope "session" needs a session_id');
    return viewer.session_id;
  }
  return '';
}

function insertMemory(db: D1Database, id: string, agentId: string, scopeId: string, m: NewMemory, now: number) {
  return db.prepare(
    `INSERT INTO memories (id, agent_id, content, summary, exchange, tags, importance, memory_class, metadata,
                           created_at, updated_at, scope, scope_id, source, valid_from)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    id, agentId, m.content, m.summary, m.exchange ?? '', JSON.stringify(m.tags), m.importance, m.memory_class,
    JSON.stringify(m.metadata), now, now, m.scope, scopeId, m.source, m.valid_from ?? null
  );
}

async function getWritable(db: D1Database, viewer: Viewer, id: string): Promise<MemoryRow | null> {
  return checkWritable(viewer, await db.prepare(`SELECT * FROM memories WHERE id = ?`).bind(id).first<MemoryRow>());
}

function checkWritable(viewer: Viewer, row: MemoryRow | null): MemoryRow | null {
  if (row && !viewer.admin && row.agent_id !== viewer.agent_id) {
    // Do not reveal another agent's private memory; shared ones are already visible to them
    if (row.scope === 'agent' || row.scope === 'session') return null;
    throw new UserError('Only the agent that wrote this memory can change it');
  }
  return row;
}

/**
 * Saves with an instant approximate vector so the caller does not wait for the AI.
 * Run embedMissing() afterwards to replace it with the full-quality one.
 */
export async function storeMemory(db: D1Database, viewer: Viewer, m: NewMemory): Promise<StoreResult> {
  const scopeId = resolveScope(viewer, m.scope);
  const supersedes = [...new Set(m.supersedes ?? [])];

  const reading = visibleMemories(db, viewer, false, [
    db.prepare(
      `SELECT id FROM memories WHERE agent_id = ? AND scope = ? AND scope_id = ? AND memory_class = ?
         AND superseded_by IS NULL AND lower(trim(content)) = lower(trim(?)) LIMIT 1`
    ).bind(viewer.agent_id, m.scope, scopeId, m.memory_class, m.content),
    db.prepare(`SELECT * FROM memories WHERE id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(supersedes)),
  ]);
  reading.catch(() => {}); // reported when awaited below
  await pause(); // so the encoding below happens while the database works
  const vector = provisional(m);
  const { memories, extra } = await reading;

  for (const id of supersedes) {
    const old = checkWritable(viewer, (extra[1]!.results as MemoryRow[]).find(r => r.id === id) ?? null);
    if (!old) throw new UserError(`Cannot supersede ${id}: not found`);
    if (old.superseded_by) throw new UserError(`Cannot supersede ${id}: already superseded by ${old.superseded_by}`);
    if (REACH[m.scope] < REACH[old.scope]) {
      throw new UserError(`Cannot supersede ${id}: it is ${old.scope}-level, so others would lose the fact. Store this at the same level`);
    }
  }
  const same = extra[0]!.results[0] as { id: string } | undefined;
  if (same && supersedes.length === 0) return { id: same.id, stored: false, duplicate: true };

  const similar = vector && m.memory_class === 'long_term'
    ? findSimilar(memories, vector.own, { agent_id: viewer.agent_id, scope: m.scope, scope_id: scopeId }, SIMILAR_THRESHOLD)
        .filter(s => !supersedes.includes(s.id))
    : [];

  const id = ulid();
  const now = Date.now();
  await db.batch([
    insertMemory(db, id, viewer.agent_id, scopeId, m, now),
    ...(vector ? [insertProvisional(db, id, vector)] : []),
    ...supersedes.map(old =>
      db.prepare(`UPDATE memories SET superseded_by = ?, superseded_at = ? WHERE id = ? AND superseded_by IS NULL`)
        .bind(id, now, old)),
  ]);
  return {
    id, stored: true,
    ...(supersedes.length ? { superseded: supersedes } : {}),
    ...(similar.length ? { similar } : {}),
  };
}

export async function supersedeMemory(db: D1Database, viewer: Viewer, oldId: string, newId: string): Promise<void> {
  if (oldId === newId) throw new UserError('A memory cannot supersede itself');
  const [old, next] = [await getWritable(db, viewer, oldId), await getMemory(db, viewer, newId)];
  if (!old || !next) throw new UserError('Not found');
  if (old.superseded_by) throw new UserError(`Already superseded by ${old.superseded_by}`);
  if (next.superseded_by) throw new UserError(`${newId} is itself outdated; use ${next.superseded_by}`);
  // Otherwise agents who can see the old fact would lose it without seeing its replacement
  if (REACH[next.scope] < REACH[old.scope]) {
    throw new UserError(`The replacement is ${next.scope}-level but the old memory is ${old.scope}-level, so others would lose the fact`);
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
  const scope: Scope = viewer.session_id ? 'session' : 'agent';
  const scopeId = resolveScope(viewer, scope);
  const vector = provisional(m);
  const id = ulid();
  const [removed] = await db.batch<{ id: string }>([
    db.prepare(
      `DELETE FROM memories WHERE agent_id = ? AND memory_class = 'working_state' AND scope = ? AND scope_id = ? RETURNING id`
    ).bind(viewer.agent_id, scope, scopeId),
    insertMemory(db, id, viewer.agent_id, scopeId, { ...m, memory_class: 'working_state', scope, source: 'observed' }, Date.now()),
    ...(vector ? [insertProvisional(db, id, vector)] : []),
  ]);
  return { id, replaced: removed!.results.length };
}

export async function getMemory(
  db: D1Database, viewer: Viewer, id: string
): Promise<(Memory & { supersedes?: { id: string; summary: string }[] }) | null> {
  const row = await db.prepare(`SELECT * FROM memories WHERE id = ?`).bind(id).first<MemoryRow>();
  if (!row) return null;
  const visible = viewer.admin || row.agent_id === viewer.agent_id || row.scope === 'shared' || row.scope === 'project';
  if (!visible) return null;
  const { results } = await db
    .prepare(`SELECT id, summary FROM memories WHERE superseded_by = ? ORDER BY created_at DESC`)
    .bind(id)
    .all<{ id: string; summary: string }>();
  return { ...rowToMemory(row), ...(results.length ? { supersedes: results } : {}) };
}

export async function updateMemory(
  db: D1Database, viewer: Viewer, id: string,
  patch: Partial<Pick<Memory, 'content' | 'summary' | 'exchange' | 'tags' | 'importance' | 'metadata'>>
): Promise<boolean> {
  const row = await getWritable(db, viewer, id);
  if (!row) return false;
  const old = rowToMemory(row);
  const next = {
    content: patch.content ?? old.content,
    summary: patch.summary ?? old.summary,
    exchange: patch.exchange ?? old.exchange,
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

export async function deleteMemory(db: D1Database, viewer: Viewer, id: string): Promise<boolean> {
  if (!(await getWritable(db, viewer, id))) return false;
  await db.prepare(`DELETE FROM memories WHERE id = ?`).bind(id).run();
  return true;
}

export interface SessionContext {
  working_state: (RecalledMemory & { content: string })[];
  essentials: RecalledMemory[];
  relevant: RecalledMemory[];
}

/** Everything an agent needs to start: where it left off, what always matters, and what bears on this task. */
export async function startSession(db: D1Database, viewer: Viewer, task?: string): Promise<SessionContext> {
  const query = task?.trim();
  const relevantTo: RecallParams = { viewer, query, memory_class: 'long_term', limit: 8 };
  const reading = visibleMemories(db, viewer, false, [
    // Deliberately includes this agent's other sessions, so a new session can pick up the last one
    db.prepare(
      `SELECT * FROM memories WHERE agent_id = ? AND memory_class = 'working_state' ORDER BY updated_at DESC LIMIT 3`
    ).bind(viewer.agent_id),
    ...(query ? [keywordSearch(db, relevantTo, query)] : []),
  ]);
  reading.catch(() => {}); // reported when awaited below
  if (query) await pause(); // so the encoding below happens while the database works
  const encoded = query ? encode(query, 'query') : null;
  const { memories, extra } = await reading;
  const relevant = query
    ? search(memories, relevantTo, query, encoded, await withOlder(db, memories, extra[1]!.results)).results : [];
  const seen = new Set(relevant.map(r => r.id));
  return {
    working_state: (extra[0]!.results as MemoryRow[]).map(r => ({
      id: r.id, agent_id: r.agent_id, summary: r.summary, content: r.content, tags: JSON.parse(r.tags) as string[],
      importance: r.importance, memory_class: r.memory_class, scope: r.scope,
      ...(r.scope_id ? { scope_id: r.scope_id } : {}), source: r.source, created_at: r.created_at,
      staleness_days: Math.floor((Date.now() - r.updated_at) / 86_400_000),
    })),
    essentials: browse(memories, { viewer, memory_class: 'long_term', min_importance: 4, limit: 12 }).filter(r => !seen.has(r.id)),
    relevant,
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
