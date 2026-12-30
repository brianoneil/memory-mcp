// Conversations run for hours beside each other, so replies also carry important facts stored since this one began.
import { CachedMemory } from './snapshot.js';
import { Viewer } from './types.js';

const MAX_NEWS = 3;
const MIN_IMPORTANCE = 4; // what a new conversation would be given at its start
const KEEP_MS = 30 * 24 * 3_600_000;

export interface NewsItem { id: string; agent_id: string; summary: string; minutes_ago: number }
export interface News { items: NewsItem[]; /** Everything up to here has been told. */ up_to: number }

export const openSession = (db: D1Database, v: Viewer, now: number) =>
  db.prepare(`INSERT OR REPLACE INTO sessions (id, agent_id, started_at, told_up_to) VALUES (?, ?, ?, ?)`).bind(v.session_id ?? '', v.agent_id, now, now);

export const readSession = (db: D1Database, v: Viewer) =>
  db.prepare(`SELECT told_up_to, stored FROM sessions WHERE id = ? AND agent_id = ?`).bind(v.session_id ?? '', v.agent_id);

/** What a conversation stored itself is not news to it. The agent's name cannot tell, because one agent runs many conversations. */
export const noteStored = (db: D1Database, v: Viewer, id: string) =>
  db.prepare(`UPDATE sessions SET stored = json_insert(stored, '$[#]', ?) WHERE id = ? AND agent_id = ?`).bind(id, v.session_id ?? '', v.agent_id);

export const noteTold = (db: D1Database, v: Viewer, upTo: number) =>
  db.prepare(`UPDATE sessions SET told_up_to = MAX(told_up_to, ?) WHERE id = ? AND agent_id = ?`).bind(upTo, v.session_id ?? '', v.agent_id).run();

export async function pruneSessions(db: D1Database, now = Date.now()): Promise<number> {
  return (await db.prepare(`DELETE FROM sessions WHERE started_at < ?`).bind(now - KEEP_MS).run()).meta.changes;
}

/** Oldest first, a few at a time; the rest follow with the next replies. `shown` is what this reply contains anyway. */
export function newsFor(
  memories: Map<string, CachedMemory>, session: { told_up_to: number; stored: string } | undefined, shown: string[]
): News | undefined {
  if (!session) return undefined;
  const fresh = [...memories.values()].filter(m =>
    m.created_at > session.told_up_to && m.importance >= MIN_IMPORTANCE && m.memory_class === 'long_term' && m.scope !== 'session' && !m.superseded_by);
  if (!fresh.length) return undefined;
  const known = new Set([...shown, ...(JSON.parse(session.stored) as string[])]);
  const items: NewsItem[] = [];
  let up_to = session.told_up_to;
  for (const m of fresh.sort((a, b) => a.created_at - b.created_at)) {
    if (!known.has(m.id)) {
      if (items.length === MAX_NEWS) break;
      items.push({ id: m.id, agent_id: m.agent_id, summary: m.summary, minutes_ago: Math.floor((Date.now() - m.created_at) / 60_000) });
    }
    up_to = m.created_at;
  }
  return { items, up_to };
}
