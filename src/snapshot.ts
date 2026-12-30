// Each worker instance keeps the memories a viewer can see in RAM, so searching needs one small database
// trip. Every read still asks D1 what changed since the copy's revision, so results are never stale.
import { Packed } from './encoder.js';
import { MemoryClass, MemoryRow, Scope, Source, Viewer } from './types.js';

const MAX_ROWS = 10_000;        // per viewer, most recently updated; older ones are still found by keyword
const MAX_CACHED_ROWS = 10_000; // across viewers, about 25 MB; the encoder needs about 55 of the 128 MB

export interface CachedMemory {
  id: string;
  agent_id: string;
  summary: string;
  tags: string[];
  importance: number;
  memory_class: MemoryClass;
  scope: Scope;
  scope_id: string;
  source: Source;
  created_at: number;
  updated_at: number;
  superseded_by: string | null;
  vector: Packed | null; // EmbeddingGemma
  own: Packed | null;    // the in-worker encoder, whole text
  fact: Packed | null;   // the in-worker encoder, fact alone
}

export type Clause = { sql: string; args: (string | number)[] };
interface Snapshot { rev: number; rows: Map<string, CachedMemory> }
type DbRow = Pick<MemoryRow, 'id' | 'agent_id' | 'summary' | 'tags' | 'importance' | 'memory_class' | 'scope' | 'scope_id'
  | 'source' | 'created_at' | 'updated_at' | 'superseded_by'> & { vector: string | null; own: string | null; fact: string | null };

export const COLUMNS = `m.id, m.agent_id, m.summary, m.tags, m.importance, m.memory_class, m.scope, m.scope_id,
  m.source, m.created_at, m.updated_at, m.superseded_by`;

const cache = new WeakMap<D1Database, Map<string, Snapshot>>();

/**
 * The single definition of which memories a viewer may see in recall. With `anySession` it covers all of the agent's own
 * sessions, so that they share one copy in RAM; isOtherSession() then hides the rest.
 */
export function visibleTo(v: Viewer, crossAgent = false, anySession = false): Clause {
  if (crossAgent && v.admin) return { sql: '1=1', args: [] };
  const parts = [`(m.scope = 'agent' AND m.agent_id = ?)`];
  const args: string[] = [v.agent_id];
  if (v.group_id) { parts.push(`(m.scope = 'shared' AND m.group_id = ?)`); args.push(v.group_id); }
  if (v.group_id && v.project) {
    // The project may have been renamed since this session started
    parts.push(`(m.scope = 'project' AND m.group_id = ? AND m.scope_id = COALESCE(
      (SELECT project FROM project_aliases WHERE group_id = ? AND alias = ?), ?))`);
    args.push(v.group_id, v.group_id, v.project, v.project);
  }
  if (anySession) {
    parts.push(`(m.scope = 'session' AND m.agent_id = ?)`);
    args.push(v.agent_id);
  } else if (v.session_id) {
    // Not by project, which may have been renamed since
    parts.push(`(m.scope = 'session' AND m.agent_id = ? AND substr(m.scope_id, instr(m.scope_id, ':') + 1) = ?)`);
    args.push(v.agent_id, v.session_id);
  }
  return { sql: `(${parts.join(' OR ')})`, args };
}

export const isOtherSession = (m: CachedMemory, v: Viewer) =>
  m.scope === 'session' && (!v.session_id || !m.scope_id.endsWith(`:${v.session_id}`));

function unpack(encoded: string | null): Packed | null {
  if (!encoded) return null;
  const bin = atob(encoded);
  const v = new Int8Array(bin.length);
  let sum = 0;
  for (let i = 0; i < bin.length; i++) {
    const x = (bin.charCodeAt(i) << 24) >> 24;
    v[i] = x;
    sum += x * x;
  }
  return sum ? { v, scale: 1 / Math.sqrt(sum) } : null;
}

export function toCached({ vector, own, fact, tags, ...rest }: DbRow): CachedMemory {
  return { ...rest, tags: JSON.parse(tags) as string[], vector: unpack(vector), own: unpack(own), fact: unpack(fact) };
}

/**
 * Current memories visible to the viewer, plus those of the agent's other sessions. `extra` statements run in the same trip and the same
 * database snapshot; their results are returned in order.
 */
export async function visibleMemories(
  db: D1Database, viewer: Viewer, crossAgent = false, extra: D1PreparedStatement[] = []
): Promise<{ memories: Map<string, CachedMemory>; extra: D1Result<any>[] }> {
  const visible = visibleTo(viewer, crossAgent, true);
  const key = JSON.stringify([visible.sql, visible.args]);
  let snapshots = cache.get(db);
  if (!snapshots) cache.set(db, (snapshots = new Map()));
  const known = snapshots.get(key);

  if (!known) {
    const [rev, rows, ...rest] = await db.batch<any>([
      db.prepare(`SELECT COALESCE(MAX(rev), 0) AS rev FROM memory_changes`),
      db.prepare(
        `SELECT ${COLUMNS}, e.vector, e.own, e.fact FROM memories m LEFT JOIN memory_embeddings e ON e.memory_id = m.id
         WHERE ${visible.sql} ORDER BY m.updated_at DESC LIMIT ${MAX_ROWS}`
      ).bind(...visible.args),
      ...extra,
    ]);
    const fresh: Snapshot = {
      rev: rev!.results[0].rev,
      rows: new Map((rows!.results as DbRow[]).map(r => [r.id, toCached(r)])),
    };
    // Another request may have stored a newer copy while we waited
    if (fresh.rev >= (snapshots.get(key)?.rev ?? 0)) remember(snapshots, key, fresh);
    return { memories: fresh.rows, extra: rest };
  }

  const [changes, ...rest] = await db.batch<any>([
    // A change with no joined memory was deleted, or is not (or no longer) visible to this viewer
    db.prepare(
      `SELECT c.rev, c.memory_id, ${COLUMNS}, e.vector, e.own, e.fact FROM memory_changes c
       LEFT JOIN memories m ON m.id = c.memory_id AND ${visible.sql}
       LEFT JOIN memory_embeddings e ON e.memory_id = m.id
       WHERE c.rev > ? ORDER BY c.rev`
    ).bind(...visible.args, known.rev),
    ...extra,
  ]);
  const newest = changes!.results.at(-1)?.rev ?? 0;
  // If a concurrent request already moved past this point, its changes include ours
  if (newest > known.rev) {
    for (const { rev: _, memory_id, ...row } of changes!.results as (DbRow & { rev: number; memory_id: string })[]) {
      if (row.id) known.rows.set(memory_id, toCached(row));
      else known.rows.delete(memory_id);
    }
    known.rev = newest;
  }
  remember(snapshots, key, known);
  return { memories: known.rows, extra: rest };
}

/** Least recently used viewers are dropped first. */
function remember(snapshots: Map<string, Snapshot>, key: string, s: Snapshot): void {
  snapshots.delete(key);
  snapshots.set(key, s);
  let total = 0;
  for (const x of snapshots.values()) total += x.rows.size;
  for (const [k, x] of snapshots) {
    if (total <= MAX_CACHED_ROWS || k === key) break;
    snapshots.delete(k);
    total -= x.rows.size;
  }
}
