import { getPlatformProxy } from 'wrangler';
import { loadEncoderFile, migrate } from '../eval/lib.js';
import { Relation } from '../src/consolidate.js';
import { encode } from '../src/encoder.js';
import worker from '../src/index.js';
import { Env } from '../src/types.js';

export async function openDb(upTo?: string) {
  const proxy = await getPlatformProxy<{ DB: D1Database }>({ configPath: 'test/wrangler.toml', persist: false });
  loadEncoderFile();
  await migrate(proxy.env.DB, upTo);
  return { db: proxy.env.DB, dispose: proxy.dispose };
}

export async function clear(db: D1Database) {
  await db.batch(
    ['memories', 'memories_archive', 'memory_embeddings', 'consolidation_proposals', 'consolidation_runs', 'events', 'agent_keys', 'oauth_tokens', 'oauth_codes', 'oauth_clients', 'share_groups', 'group_members', 'projects', 'project_aliases', 'sessions']
      .map(t => db.prepare(`DELETE FROM ${t}`))
  );
}

/**
 * Offline stand-in. Embeddings come from the in-worker encoder, so meaning still works; judgements and
 * merge text are whatever the test says. Real model quality is measured by `npm run eval`.
 */
export function fakeAi(
  relation: (older: string, newer: string) => Relation = () => 'related',
  merge: unknown = { content: 'merged fact', summary: 'merged' }
): Ai {
  return {
    run: async (_model: string, input: any) => {
      if (input.text) return { data: input.text.map((t: string) => [...(encode(t.replace(/^title: none \| text: /, ''), 'query')?.gemma ?? new Float32Array(768))]) };
      if (input.questions) {
        const choice = relation(input.state.older, input.state.newer);
        return { answers: { relation: { choice, probabilities: { [choice]: 0.9 } } } };
      }
      return { response: merge };
    },
  } as unknown as Ai;
}

export const brokenAi = { run: async () => { throw new Error('AI is down'); } } as unknown as Ai;

/** Talks to the real worker entry point over HTTP and MCP. `env` is read on every request, so tests can swap parts of it. */
export function client(env: () => Env) {
  async function http(method: string, path: string, body?: unknown, key: string | null = 'admin-key', on: Env = env()) {
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (key) headers.Authorization = `Bearer ${key}`;
    const req = new Request(`http://test${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const res = await worker.fetch!(req as any, on, ctx);
    const text = await res.text();
    await Promise.all(pending);
    return { status: res.status, text, json: () => JSON.parse(text.startsWith('event:') ? text.match(/^data: (.*)$/m)![1]! : text) };
  }

  async function rpc(key: string, method: string, params: object) {
    return (await http('POST', '/mcp', { jsonrpc: '2.0', id: 1, method, params }, key)).json();
  }

  /** Calls a tool; throws the tool's error message if it failed. */
  async function call(key: string, name: string, args: object = {}): Promise<any> {
    const r = await rpc(key, 'tools/call', { name, arguments: args });
    if (r.error) throw new Error(r.error.message);
    const text = r.result.content[0].text;
    let data: any;
    try { data = JSON.parse(text); } catch { throw new Error(text); }
    if (r.result.isError) throw new Error(data.error);
    return data;
  }

  const newKey = async (agent_id: string, group_id = ''): Promise<string> =>
    (await http('POST', '/api/keys', { agent_id, group_id })).json().key;
  const newGroup = async (name = 'team'): Promise<string> => (await http('POST', '/api/groups', { name })).json().id;
  const store = (key: string, content: string, extra: object = {}) => call(key, 'store_memory', { content, summary: content, about: 'agent', ...extra });
  const open = async (key: string, workspace?: string): Promise<string> => (await call(key, 'start_session', { workspace })).session;
  const find = async (key: string, query: string, extra: object = {}): Promise<string[]> =>
    (await call(key, 'recall_memories', { query, ...extra })).results.map((r: any) => r.summary);

  return { http, rpc, call, newKey, newGroup, store, open, find };
}
