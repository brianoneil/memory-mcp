import { ulid } from 'ulid';
import { groupOf, joinGroup, readHandle } from './groups.js';
import { Env, UserError, Viewer } from './types.js';

/** The API_KEY secret is the admin. Agent keys are tied to one agent_id and can only act as that agent. */
export type Identity = { admin: true } | { admin: false; agent_id: string; group_id: string };

export async function sha256(s: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function randomToken(prefix: string): string {
  return prefix + [...crypto.getRandomValues(new Uint8Array(24))].map(b => b.toString(16).padStart(2, '0')).join('');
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
  // OAuth access tokens are short-lived, so they are checked on every request instead of cached
  if (token.startsWith('mat_')) {
    const verified = env.DB
      .prepare(
        `SELECT k.agent_id, COALESCE(g.group_id, '') AS group_id FROM oauth_tokens t JOIN agent_keys k ON k.id = t.key_id
         LEFT JOIN group_members g ON g.agent_id = k.agent_id
         WHERE t.token_hash = ? AND t.expires_at > ? AND k.revoked_at IS NULL`
      )
      .bind(hash, Date.now())
      .first<{ agent_id: string; group_id: string }>()
      .then((row): Identity | null => row ? { admin: false, agent_id: row.agent_id, group_id: row.group_id } : null);
    return { assumed: null, verified };
  }
  // Refresh tokens (mrt_) are not bearer tokens, and unknown prefixes get no database lookup
  if (!token.startsWith('mem_')) return no;

  let seen = recentlySeen.get(env.DB);
  if (!seen) recentlySeen.set(env.DB, (seen = new Map()));
  const known = seen;
  const verified = env.DB
    .prepare(
      `SELECT k.agent_id, COALESCE(g.group_id, '') AS group_id FROM agent_keys k
       LEFT JOIN group_members g ON g.agent_id = k.agent_id WHERE k.key_hash = ? AND k.revoked_at IS NULL`
    )
    .bind(hash)
    .first<{ agent_id: string; group_id: string }>()
    .then((row): Identity | null => {
      if (!row) { known.delete(hash); return null; }
      const who: Identity = { admin: false, agent_id: row.agent_id, group_id: row.group_id };
      if (known.size >= MAX_SEEN) known.clear();
      known.set(hash, who);
      return who;
    });
  return { assumed: known.get(hash) ?? null, verified };
}

export async function toViewer(db: D1Database, who: Identity, args: { agent_id?: string; session?: string }): Promise<Viewer> {
  const context = readHandle(args.session);
  if (who.admin) {
    if (!args.agent_id) throw new UserError('agent_id is required when using the admin key');
    return { agent_id: args.agent_id, admin: true, group_id: await groupOf(db, args.agent_id), ...context };
  }
  if (args.agent_id && args.agent_id !== who.agent_id) {
    throw new UserError(`This key belongs to agent "${who.agent_id}" and cannot act as "${args.agent_id}"`);
  }
  return { agent_id: who.agent_id, admin: false, group_id: who.group_id, ...context };
}

/** The key itself is returned once and never stored. */
export async function createKey(db: D1Database, agentId: string, groupId = '') {
  await joinGroup(db, agentId, groupId);
  const key = randomToken('mem_');
  const id = ulid();
  await db
    .prepare(`INSERT INTO agent_keys (id, agent_id, key_hash, created_at) VALUES (?, ?, ?, ?)`)
    .bind(id, agentId, await sha256(key), Date.now())
    .run();
  return { id, agent_id: agentId, key };
}

/** An OAuth client's refresh token. The agent key row is the credential the dashboard lists and revokes. */
export async function createOAuthKey(db: D1Database, agentId: string, groupId: string, clientId: string) {
  await joinGroup(db, agentId, groupId);
  const refreshToken = randomToken('mrt_');
  const id = ulid();
  await db
    .prepare(
      `INSERT INTO agent_keys (id, agent_id, key_hash, created_at, kind, client_id)
       VALUES (?, ?, ?, ?, 'oauth', ?)`
    )
    .bind(id, agentId, await sha256(refreshToken), Date.now(), clientId)
    .run();
  return { id, refresh_token: refreshToken };
}

export async function listKeys(db: D1Database) {
  const { results } = await db
    .prepare(
      `SELECT k.id, k.agent_id, k.created_at, k.revoked_at, k.kind, c.client_name
       FROM agent_keys k LEFT JOIN oauth_clients c ON c.client_id = k.client_id
       ORDER BY k.created_at DESC`
    )
    .all();
  return results;
}

export async function revokeKey(db: D1Database, id: string): Promise<boolean> {
  const r = await db.prepare(`UPDATE agent_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`).bind(Date.now(), id).run();
  return r.meta.changes > 0;
}
