import { ulid } from 'ulid';
import { Env, UserError, Viewer } from './types.js';

/** The API_KEY secret is the admin. Agent keys are tied to one agent_id and can only act as that agent. */
export type Identity = { admin: true } | { admin: false; agent_id: string; can_share: boolean };

async function sha256(s: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

const recentlySeen = new WeakMap<D1Database, Map<string, Identity>>();
const MAX_SEEN = 1000;

/**
 * `verified` is the real answer. `assumed` is what this key was last time, available without waiting for
 * the database: use it to start read-only work early, but never reply until `verified` agrees.
 */
export async function authenticate(request: Request, env: Env): Promise<{ assumed: Identity | null; verified: Promise<Identity | null> }> {
  const no = { assumed: null, verified: Promise.resolve(null) };
  const header = request.headers.get('Authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token) return no;
  const hash = await sha256(token);
  // Comparing hashes means response timing reveals nothing about the key
  if (env.API_KEY && hash === (await sha256(env.API_KEY))) {
    const admin: Identity = { admin: true };
    return { assumed: admin, verified: Promise.resolve(admin) };
  }
  let seen = recentlySeen.get(env.DB);
  if (!seen) recentlySeen.set(env.DB, (seen = new Map()));
  const known = seen;
  const verified = env.DB
    .prepare(`SELECT agent_id, can_share FROM agent_keys WHERE key_hash = ? AND revoked_at IS NULL`)
    .bind(hash)
    .first<{ agent_id: string; can_share: number }>()
    .then((row): Identity | null => {
      if (!row) { known.delete(hash); return null; }
      const who: Identity = { admin: false, agent_id: row.agent_id, can_share: row.can_share === 1 };
      if (known.size >= MAX_SEEN) known.clear();
      known.set(hash, who);
      return who;
    });
  return { assumed: known.get(hash) ?? null, verified };
}

export function toViewer(who: Identity, args: { agent_id?: string; project?: string; session_id?: string }): Viewer {
  const context = { project: args.project, session_id: args.session_id };
  if (who.admin) {
    if (!args.agent_id) throw new UserError('agent_id is required when using the admin key');
    return { agent_id: args.agent_id, admin: true, can_share: true, ...context };
  }
  if (args.agent_id && args.agent_id !== who.agent_id) {
    throw new UserError(`This key belongs to agent "${who.agent_id}" and cannot act as "${args.agent_id}"`);
  }
  return { agent_id: who.agent_id, admin: false, can_share: who.can_share, ...context };
}

/** The key itself is returned once and never stored. */
export async function createKey(db: D1Database, agentId: string, canShare: boolean) {
  const key = 'mem_' + [...crypto.getRandomValues(new Uint8Array(24))].map(b => b.toString(16).padStart(2, '0')).join('');
  const id = ulid();
  await db
    .prepare(`INSERT INTO agent_keys (id, agent_id, key_hash, can_share, created_at) VALUES (?, ?, ?, ?, ?)`)
    .bind(id, agentId, await sha256(key), canShare ? 1 : 0, Date.now())
    .run();
  return { id, agent_id: agentId, can_share: canShare, key };
}

export async function listKeys(db: D1Database) {
  const { results } = await db
    .prepare(`SELECT id, agent_id, can_share, created_at, revoked_at FROM agent_keys ORDER BY created_at DESC`)
    .all();
  return results;
}

export async function revokeKey(db: D1Database, id: string): Promise<boolean> {
  const r = await db.prepare(`UPDATE agent_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`).bind(Date.now(), id).run();
  return r.meta.changes > 0;
}
