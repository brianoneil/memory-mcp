// Drives the real worker entry point over HTTP and MCP, with a real local D1.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import worker from '../src/index.js';
import { encodeVector } from '../src/embed.js';
import { search } from '../src/search.js';
import { toCached } from '../src/snapshot.js';
import { Env } from '../src/types.js';
import { brokenAi, clear, fakeAi, openDb } from './helpers.js';

let env: Env;
let dispose: () => Promise<void>;
beforeAll(async () => {
  const opened = await openDb();
  dispose = opened.dispose;
  env = { DB: opened.db, API_KEY: 'admin-key', AI: fakeAi() };
});
afterAll(() => dispose());
beforeEach(async () => { await clear(env.DB); env.AI = fakeAi(); });

async function http(method: string, path: string, body?: unknown, key: string | null = 'admin-key', on: Env = env) {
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

const newKey = async (agent_id: string, can_share = false): Promise<string> =>
  (await http('POST', '/api/keys', { agent_id, can_share })).json().key;
const store = (key: string, content: string, extra: object = {}) => call(key, 'store_memory', { content, summary: content, ...extra });
const find = async (key: string, query: string, extra: object = {}): Promise<string[]> =>
  (await call(key, 'recall_memories', { query, ...extra })).results.map((r: any) => r.summary);

describe('access', () => {
  test('rejects missing, wrong and revoked keys', async () => {
    const key = await newKey('ann');
    expect((await http('GET', '/api/stats', undefined, null)).status).toBe(401);
    expect((await http('POST', '/mcp', {}, 'nope')).status).toBe(401);
    await store(key, 'works before revoking');
    const [{ id }] = (await http('GET', '/api/keys')).json();
    await http('DELETE', `/api/keys/${id}`);
    expect((await http('POST', '/mcp', {}, key)).status).toBe(401);
  });

  test('an empty admin secret does not let anyone in', async () => {
    const saved = env.API_KEY;
    env.API_KEY = '';
    expect((await http('GET', '/api/stats', undefined, '')).status).toBe(401);
    env.API_KEY = undefined as unknown as string;
    expect((await http('GET', '/api/stats', undefined, 'undefined')).status).toBe(401);
    env.API_KEY = saved;
  });

  test('keys are stored only as hashes', async () => {
    const key = await newKey('ann');
    const rows = JSON.stringify((await env.DB.prepare('SELECT * FROM agent_keys').all()).results);
    expect(rows).not.toContain(key);
    expect((await http('GET', '/api/keys')).text).not.toContain('key_hash');
  });

  test('an agent key cannot use the REST API, act as someone else, or approve changes', async () => {
    const key = await newKey('ann');
    for (const [m, p] of [['GET', '/api/memories'], ['POST', '/api/keys'], ['POST', '/api/proposals/x/apply']] as const) {
      expect((await http(m, p, m === 'POST' ? {} : undefined, key)).status).toBe(403);
    }
    await expect(store(key, 'x', { agent_id: 'bob' })).rejects.toThrow('cannot act as "bob"');
    await expect(call(key, 'recall_memories', { cross_agent: true })).rejects.toThrow('admin key');
    const tools = (await rpc(key, 'tools/list', {})).result.tools.map((t: any) => t.name);
    expect(tools).toContain('start_session');
    expect(tools).not.toContain('list_agents');
  });

  test("an agent cannot read, edit, retire or delete another agent's private memory", async () => {
    const [ann, bob] = [await newKey('ann'), await newKey('bob')];
    const { id } = await store(ann, 'ann keeps a private diary');
    const mine = await store(bob, 'bob owns this');
    await Promise.all([
      call(bob, 'get_memory', { id }), call(bob, 'update_memory', { id, content: 'hacked' }), call(bob, 'delete_memory', { id }),
      call(bob, 'supersede_memory', { old_id: id, new_id: mine.id }), store(bob, 'takeover', { supersedes: [id] }),
    ].map(attempt => expect(attempt).rejects.toThrow(/not found/i)));
    expect((await call(ann, 'get_memory', { id })).content).toBe('ann keeps a private diary');
  });
});

describe('levels: who can see a memory', () => {
  test('each level reaches exactly the right agents', async () => {
    const [ann, bob] = [await newKey('ann', true), await newKey('bob')];
    await store(ann, 'zebra shared fact', { scope: 'shared' });
    await store(ann, 'zebra project fact', { scope: 'project', project: 'apollo' });
    await store(ann, 'zebra agent fact', { scope: 'agent' });
    await store(ann, 'zebra session fact', { scope: 'session', session_id: 's1' });
    const sees = async (key: string, ctx: object) =>
      (await find(key, 'zebra fact', ctx)).map(s => s.split(' ')[1]).sort();

    expect(await sees(ann, {})).toEqual(['agent', 'shared']);
    expect(await sees(ann, { project: 'apollo', session_id: 's1' })).toEqual(['agent', 'project', 'session', 'shared']);
    expect(await sees(ann, { session_id: 's2' })).toEqual(['agent', 'shared']);
    expect(await sees(bob, {})).toEqual(['shared']);
    expect(await sees(bob, { project: 'apollo', session_id: 's1' })).toEqual(['project', 'shared']);
    expect(await sees(bob, { project: 'gemini' })).toEqual(['shared']);
    expect(await sees('admin-key', { agent_id: 'bob', cross_agent: true })).toHaveLength(4);
  });

  test('writing shared or project memories needs permission, and only the author can change them', async () => {
    const [ann, bob] = [await newKey('ann', true), await newKey('bob')];
    await expect(store(bob, 'x', { scope: 'shared' })).rejects.toThrow('cannot write shared');
    await expect(store(bob, 'x', { scope: 'project', project: 'p' })).rejects.toThrow('cannot write project');
    const { id } = await store(ann, 'shared truth', { scope: 'shared' });
    expect((await call(bob, 'get_memory', { id })).agent_id).toBe('ann');
    await expect(call(bob, 'update_memory', { id, content: 'lies' })).rejects.toThrow('Only the agent that wrote');
    await expect(call(bob, 'delete_memory', { id })).rejects.toThrow('Only the agent that wrote');
  });

  test('project and session levels need their ID', async () => {
    const ann = await newKey('ann', true);
    await expect(store(ann, 'x', { scope: 'project' })).rejects.toThrow('needs a project');
    await expect(store(ann, 'x', { scope: 'session' })).rejects.toThrow('needs a session_id');
  });

  test('a narrow memory cannot retire a widely shared one', async () => {
    const ann = await newKey('ann', true);
    const { id } = await store(ann, 'office wifi is Heron', { scope: 'shared' });
    await expect(store(ann, 'office wifi is Egret', { supersedes: [id] })).rejects.toThrow('others would lose the fact');
    const narrow = await store(ann, 'office wifi is Egret');
    await expect(call(ann, 'supersede_memory', { old_id: id, new_id: narrow.id })).rejects.toThrow('others would lose the fact');
  });
});

describe('levels: importance', () => {
  test('every level 1-5 can be stored, filtered and updated; others are refused', async () => {
    const ann = await newKey('ann');
    for (const importance of [1, 2, 3, 4, 5]) await store(ann, `walrus note number${importance}`, { importance });
    for (const min of [1, 2, 3, 4, 5]) {
      const r = await call(ann, 'recall_memories', { query: 'walrus note', min_importance: min });
      expect(r.results.map((m: any) => m.importance).sort()).toEqual([1, 2, 3, 4, 5].filter(i => i >= min));
    }
    for (const importance of [0, 6, 2.5]) await expect(store(ann, 'bad', { importance })).rejects.toThrow();
  });

  test('importance breaks ties but never beats relevance', async () => {
    const ann = await newKey('ann');
    await store(ann, 'the penguin colony has 40 birds in the north', { importance: 2 });
    await store(ann, 'the penguin colony has 40 birds in the south', { importance: 5 });
    await store(ann, 'quarterly revenue forecast spreadsheet', { importance: 5 });
    expect((await find(ann, 'how many birds in the penguin colony'))[0]).toContain('south');
    expect((await find(ann, 'how many birds in the north penguin colony'))[0]).toContain('north');
    expect(await find(ann, 'penguin colony count')).not.toContain('quarterly revenue forecast spreadsheet');
  });

  test('sessions start with importance 4 and 5 only', async () => {
    const ann = await newKey('ann');
    for (const importance of [1, 2, 3, 4, 5]) await store(ann, `fact at level ${importance} ${'abcde'[importance - 1]}`, { importance });
    const s = await call(ann, 'start_session');
    expect(s.essentials.map((m: any) => m.importance)).toEqual([5, 4]);
  });
});

describe('search', () => {
  test('punctuation, operators and hyphens are safe', async () => {
    const ann = await newKey('ann');
    await store(ann, 'User prefers dark mode');
    for (const q of ['dark-mode', 'what about dark mode?', '"dark" AND (mode', 'content:dark*', 'NEAR(dark mode)']) {
      expect(await find(ann, q), q).toEqual(['User prefers dark mode']);
    }
    await find(ann, "x'; DROP TABLE memories;--");
    for (const q of ['???', '-', '日本語']) expect(await find(ann, q), q).toEqual([]);
  });

  test('nothing relevant returns nothing', async () => {
    const ann = await newKey('ann');
    await store(ann, 'likes tea', { importance: 5 });
    expect(await find(ann, 'kubernetes cluster version')).toEqual([]);
  });

  test('a near miss is offered separately and labelled, never as a confident result', async () => {
    const ann = await newKey('ann');
    await store(ann, 'User is severely allergic to peanuts and carries an EpiPen.');
    let near: any;
    for (const query of ['lunch', 'restaurant booking', 'what should we cook', 'menu ideas for a party', 'snacks']) {
      const r = await call(ann, 'recall_memories', { query });
      if (r.results.length === 0 && r.weak_matches) near = r;
    }
    expect(near.weak_matches).toHaveLength(1);
    await call(ann, 'get_memory', { id: near.weak_matches[0].id });
    expect((await http('GET', '/api/metrics')).json().recall.weak_opened).toBeGreaterThan(0);
  });

  test('a memory is found by details that are only in the exchange it came from', async () => {
    const ann = await newKey('ann');
    const { id } = await store(ann, 'Priya enjoyed the holiday', {
      exchange: 'Robin: How was Lisbon?\nPriya: Wonderful! We took the number 28 tram and ate custard tarts.',
    });
    await store(ann, 'Priya works in the finance team');
    for (const q of ['who ate custard tarts?', 'which city did Priya visit?']) expect((await find(ann, q))[0], q).toBe('Priya enjoyed the holiday');
    expect((await call(ann, 'get_memory', { id })).exchange).toContain('custard tarts');
    await call(ann, 'update_memory', { id, exchange: 'Priya: We went to Oslo instead.' });
    expect(await find(ann, 'who ate custard tarts?')).toEqual([]);
    expect((await find(ann, 'did Priya go to Oslo?'))[0]).toBe('Priya enjoyed the holiday');
    await expect(store(ann, 'too long', { exchange: 'x'.repeat(4001) })).rejects.toThrow();
  });

  test('a date in the question favours memories from that day', async () => {
    const ann = await newKey('ann');
    const days = ['2025-03-04', '2025-06-18', '2025-09-30'];
    for (const day of days) {
      const { id } = await store(ann, `Went running with the club, route ${day.slice(-1)}`);
      await env.DB.prepare(`UPDATE memories SET created_at = ? WHERE id = ?`).bind(Date.parse(day), id).run();
    }
    expect((await find(ann, 'where did they run on 18 June 2025?'))[0]).toContain('route 8');
    expect((await find(ann, 'where did they run in September 2025?'))[0]).toContain('route 0');
  });

  test('repeats of one fact do not crowd out a different answer', () => {
    const at = (...v: number[]) => [...v, ...new Array<number>(16 - v.length).fill(0)];
    const memory = (id: string, v: number[]) => toCached({
      id, agent_id: 'ann', summary: id, tags: '[]', importance: 3, memory_class: 'long_term', scope: 'agent', scope_id: '', source: 'user_stated',
      created_at: 1, updated_at: 1, superseded_by: null, vector: encodeVector(Float32Array.from(v)), own: null, fact: null,
    });
    const all = [1, 2, 3, 4, 5, 6].map(n => memory(`repeat ${n}`, at(0.8, 0.6))).concat(memory('different', at(0.79, 0, 0.61)));
    const question = Float32Array.from(at(1));
    const { results } = search(new Map(all.map(m => [m.id, m])), { viewer: { agent_id: 'ann', admin: false, can_share: false }, limit: 5 },
      'a question', { gemma: question, own: question }, []);
    expect(results.map(r => r.id).slice(0, 2)).toEqual(['repeat 1', 'different']);
  });

  test('tags match whole tags only', async () => {
    const ann = await newKey('ann');
    await store(ann, 'owl one', { tags: ['work', 'a"b'] });
    await store(ann, 'owl two', { tags: ['workout'] });
    expect(await find(ann, 'owl', { tags: ['work'] })).toEqual(['owl one']);
    expect(await find(ann, 'owl', { tags: ['a"b'] })).toEqual(['owl one']);
  });

  test('an edited memory is found by its new text, not its old text', async () => {
    const ann = await newKey('ann');
    const { id } = await store(ann, 'favourite fruit mango');
    await call(ann, 'update_memory', { id, content: 'the office printer needs toner', summary: 'the office printer needs toner' });
    expect(await find(ann, 'printer toner')).toHaveLength(1);
    expect(await find(ann, 'mango')).toEqual([]);
  });

  test('an AI outage changes nothing agents can see, and maintenance repairs it', async () => {
    const ann = await newKey('ann');
    env.AI = brokenAi;
    await store(ann, 'User has a dog named Biscuit');
    expect(await find(ann, 'what pet do they have?')).toHaveLength(1);
    expect((await http('GET', '/api/metrics')).json().memories.awaiting_vectors).toBe(1);
    env.AI = fakeAi();
    await worker.scheduled!({} as ScheduledController, env, {} as ExecutionContext);
    expect((await http('GET', '/api/metrics')).json().memories.awaiting_vectors).toBe(0);
  });

  test('searching never calls the AI', async () => {
    const ann = await newKey('ann');
    await store(ann, 'User has a dog named Biscuit');
    let calls = 0;
    env.AI = { run: async () => { calls++; throw new Error('should not be called'); } } as unknown as Ai;
    await find(ann, 'what pet do they have?');
    await call(ann, 'start_session', { task: 'buy pet food' });
    expect(calls).toBe(0);
  });
});

describe('in-memory copies are never stale', () => {
  // A second Env object over the same database behaves like another worker instance with its own copy
  const otherInstance = (): Env => {
    const db = env.DB;
    return { ...env, DB: new Proxy(db, { get: (t, k) => { const v = (t as any)[k]; return typeof v === 'function' ? v.bind(t) : v; } }) };
  };
  const findOn = async (on: Env, key: string, query: string, extra = {}) => {
    const r = await http('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'recall_memories', arguments: { query, ...extra } } }, key, on);
    return JSON.parse(r.json().result.content[0].text).results.map((m: any) => m.summary);
  };

  test('every kind of change made through one instance is seen at once by another', async () => {
    const [ann, bob] = [await newKey('ann', true), await newKey('bob')];
    const b = otherInstance();
    expect(await findOn(b, ann, 'dog')).toEqual([]); // warm the other copy while empty
    expect(await findOn(b, bob, 'dog')).toEqual([]);

    const { id } = await store(ann, 'the dog is called Biscuit');
    expect(await findOn(b, ann, 'dog')).toEqual(['the dog is called Biscuit']);
    expect(await findOn(b, bob, 'dog')).toEqual([]);

    await call(ann, 'update_memory', { id, content: 'the dog is called Waffles', summary: 'the dog is called Waffles' });
    expect(await findOn(b, ann, 'dog')).toEqual(['the dog is called Waffles']);

    const next = await store(ann, 'the dog is called Pickle', { scope: 'shared', supersedes: [id] });
    expect(await findOn(b, ann, 'dog')).toEqual(['the dog is called Pickle']);
    expect(await findOn(b, bob, 'dog')).toEqual(['the dog is called Pickle']);

    await call(ann, 'delete_memory', { id: next.id });
    expect(await findOn(b, ann, 'dog')).toEqual([]);
    expect(await findOn(b, bob, 'dog')).toEqual([]);
  });

  test('many reads and writes at once end up consistent', async () => {
    const ann = await newKey('ann');
    const b = otherInstance();
    const names = ['red', 'blue', 'green', 'yellow', 'purple', 'orange', 'brown', 'pink'];
    await Promise.all(names.flatMap(n => [store(ann, `the ${n} bicycle is in the garage`), findOn(b, ann, 'bicycle'), find(ann, 'bicycle')]));
    for (const seen of [await findOn(b, ann, 'bicycle in the garage', { limit: 50 }), await find(ann, 'bicycle in the garage', { limit: 50 })]) {
      expect(seen).toHaveLength(names.length);
    }
  });

  test('the dashboard can turn sharing on and off for a key', async () => {
    const key = await newKey('ann');
    const b = otherInstance();
    const share = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'store_memory', arguments: { content: 'x', summary: 'x', scope: 'shared' } } };
    expect((await http('POST', '/mcp', share, key, b)).text).toContain('cannot write shared');
    const [{ id }] = (await http('GET', '/api/keys')).json();
    expect((await http('PATCH', `/api/keys/${id}`, { can_share: true })).status).toBe(200);
    expect((await http('GET', '/api/keys')).json()[0].can_share).toBe(1);
    expect((await http('POST', '/mcp', share, key, b)).text).not.toContain('cannot write shared');
    await http('PATCH', `/api/keys/${id}`, { can_share: false });
    expect((await http('POST', '/mcp', share, key, b)).text).toContain('cannot write shared');
    expect((await http('PATCH', `/api/keys/${id}`, { can_share: 'yes' })).status).toBe(400);
    await http('DELETE', `/api/keys/${id}`);
    expect((await http('PATCH', `/api/keys/${id}`, { can_share: true })).status).toBe(400);
  });

  test('a revoked or downgraded key loses access at once on an instance that remembers it', async () => {
    const key = await newKey('ann', true);
    const b = otherInstance();
    await store(key, 'the safe code is 1234');
    expect(await findOn(b, key, 'safe code')).toHaveLength(1);
    await env.DB.prepare(`UPDATE agent_keys SET can_share = 0`).run();
    const share = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'store_memory', arguments: { content: 'x', summary: 'x', scope: 'shared' } } };
    expect((await http('POST', '/mcp', share, key, b)).text).toContain('cannot write shared');
    await env.DB.prepare(`UPDATE agent_keys SET revoked_at = 1`).run();
    const read = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'recall_memories', arguments: { query: 'safe code' } } };
    const r = await http('POST', '/mcp', read, key, b);
    expect(r.status).toBe(401);
    expect(r.text).not.toContain('1234');
  });
});

describe('facts that change', () => {
  test('superseding hides the old fact but keeps its history', async () => {
    const ann = await newKey('ann');
    const old = await store(ann, 'Sam lives in Boston');
    const next = await store(ann, 'Sam lives in Denver');
    expect(next.similar[0].id).toBe(old.id);
    await call(ann, 'supersede_memory', { old_id: old.id, new_id: next.id });
    expect(await find(ann, 'where Sam lives')).toEqual(['Sam lives in Denver']);
    expect(await find(ann, 'where Sam lives', { include_history: true })).toHaveLength(2);
    expect((await call(ann, 'get_memory', { id: next.id })).supersedes).toEqual([{ id: old.id, summary: 'Sam lives in Boston' }]);
    await expect(call(ann, 'supersede_memory', { old_id: old.id, new_id: next.id })).rejects.toThrow('Already superseded');
    await expect(call(ann, 'supersede_memory', { old_id: next.id, new_id: old.id })).rejects.toThrow('itself outdated');
  });

  test('a bad ID in supersedes stores nothing', async () => {
    const ann = await newKey('ann');
    await expect(store(ann, 'new fact', { supersedes: ['missing'] })).rejects.toThrow('not found');
    expect((await http('GET', '/api/memories')).json()).toEqual([]);
  });

  test('exact duplicates are not stored twice, but a retired fact can become true again', async () => {
    const ann = await newKey('ann');
    const a = await store(ann, 'Lives in Boston');
    expect(await store(ann, ' lives in boston ')).toEqual({ id: a.id, stored: false, duplicate: true });
    await store(ann, 'Lives in Denver', { supersedes: [a.id] });
    expect((await store(ann, 'Lives in Boston')).stored).toBe(true);
  });
});

describe('working state', () => {
  const save = (key: string, text: string, extra = {}) => call(key, 'update_working_state', { content: text, summary: text, ...extra });

  test('parallel sessions do not overwrite each other, and a new session sees them', async () => {
    const ann = await newKey('ann');
    await Promise.all([save(ann, 'fixing login', { session_id: 's1' }), save(ann, 'writing docs', { session_id: 's2' })]);
    expect((await save(ann, 'login fixed', { session_id: 's1' })).replaced).toBe(1);
    const s = await call(ann, 'start_session', { session_id: 's3' });
    expect(s.working_state.map((w: any) => w.content).sort()).toEqual(['login fixed', 'writing docs']);
  });

  test('concurrent updates to one slot leave exactly one', async () => {
    const ann = await newKey('ann');
    await Promise.all(['one', 'two', 'three', 'four'].map(t => save(ann, t)));
    expect((await call(ann, 'start_session')).working_state).toHaveLength(1);
  });

  test('never touches long-term memories', async () => {
    const ann = await newKey('ann');
    await store(ann, 'the spare key is under the flowerpot');
    await save(ann, 'drafting the invoice email');
    expect((await find(ann, 'where is the spare key'))[0]).toBe('the spare key is under the flowerpot');
  });
});

describe('metrics', () => {
  test('reports search quality, writes, errors and latency', async () => {
    const ann = await newKey('ann');
    const { id } = await store(ann, 'heron nesting season');
    await store(ann, 'heron nesting season');
    const hit = await call(ann, 'recall_memories', { query: 'heron nesting' });
    await call(ann, 'recall_memories', { query: 'submarine cable' });
    await call(ann, 'get_memory', { id });
    await call(ann, 'recall_feedback', { recall_id: hit.recall_id, helpful: true });
    await call(ann, 'get_memory', { id: 'missing' }).catch(() => {});
    const v2 = await store(ann, 'heron nesting season is spring', { supersedes: [id] });
    const v3 = await store(ann, 'heron nesting season is summer');
    await call(ann, 'supersede_memory', { old_id: v2.id, new_id: v3.id });
    const m = (await http('GET', '/api/metrics?days=1')).json();
    expect(m.recall).toMatchObject({ searches: 2, empty_rate: 0.5, opened_rate: 1, helpful_rate: 1 });
    expect(m.recall.recent_empty.map((q: any) => q.query)).toEqual(['submarine cable']);
    expect(m.writes).toMatchObject({ stored: 3, duplicates_blocked: 1, superseded: 2 });
    expect(m.memories).toMatchObject({ current: 1, superseded: 2, not_recalled: 1, awaiting_vectors: 0 });
    const get = m.operations.find((o: any) => o.op === 'get_memory');
    expect(get).toMatchObject({ count: 2, error_rate: 0.5 });
    expect(get.p50_ms).toBeTypeOf('number');
  });

  test('an empty database reports cleanly', async () => {
    const r = await http('GET', '/api/metrics');
    expect(r.status).toBe(200);
    expect(r.json()).toMatchObject({ recall: { searches: 0, empty_rate: null }, memories: { current: 0 } });
  });

  test('live view counts searches, hits and the memories they returned', async () => {
    const ann = await newKey('ann');
    const { id } = await store(ann, 'heron nesting season');
    await call(ann, 'recall_memories', { query: 'heron nesting' });
    await call(ann, 'recall_memories', { query: 'submarine cable' });

    const live = (await http('GET', '/api/live?minutes=5')).json();
    expect(live.totals).toMatchObject({ searches: 2, hits: 1, empty: 1, hit_rate: 0.5 });
    expect(live.top_memories[0]).toMatchObject({ id, hits: 1 });
    expect(live.events.some((e: any) => e.op === 'recall_memories' && e.detail.query === 'heron nesting')).toBe(true);
    // One bucket per minute, including the quiet ones, so a gap in the chart means no traffic
    expect(live.buckets).toHaveLength(5);
    expect(live.buckets.every((b: any) => typeof b.t === 'number' && typeof b.searches === 'number')).toBe(true);
    expect(live.buckets.reduce((a: number, b: any) => a + b.hits, 0)).toBe(1);
  });

  test('the live snapshot carries the sidebar, so a new agent appears without a reload', async () => {
    const before = (await http('GET', '/api/live?minutes=5')).json();
    expect(before.sidebar).toMatchObject({ stats: { total_memories: 0, total_agents: 0 }, agents: [] });

    const ann = await newKey('ann');
    await store(ann, 'heron nesting season');

    const after = (await http('GET', '/api/live?minutes=5')).json();
    expect(after.sidebar.stats).toMatchObject({ total_memories: 1, total_agents: 1 });
    expect(after.sidebar.stats.by_importance).toEqual([{ importance: 3, count: 1 }]);
    expect(after.sidebar.agents[0]).toMatchObject({ agent_id: 'ann', count: 1 });
    // The REST endpoints and the push must never disagree
    expect((await http('GET', '/api/agents')).json()).toEqual(after.sidebar.agents);
    expect((await http('GET', '/api/stats')).json()).toEqual(after.sidebar.stats);
  });

  test('a memory deleted after it was recalled drops out of the ranking', async () => {
    const ann = await newKey('ann');
    const { id } = await store(ann, 'heron nesting season');
    await call(ann, 'recall_memories', { query: 'heron nesting' });
    expect((await http('GET', '/api/live?minutes=5')).json().top_memories[0]).toMatchObject({ id });

    await call(ann, 'delete_memory', { id });
    const after = (await http('GET', '/api/live?minutes=5')).json();
    // A row you cannot open is noise in the chart, so it is dropped; the search still counts
    expect(after.top_memories).toEqual([]);
    expect(after.totals.hits).toBe(1);
  });

  test('live view clamps its window and is clean with no traffic', async () => {
    const idle = (await http('GET', '/api/live')).json();
    expect(idle.buckets).toHaveLength(30);
    expect(idle.totals).toMatchObject({ ops: 0, searches: 0, hit_rate: null, p50_ms: null });
    expect(idle.top_memories).toEqual([]);
    expect((await http('GET', '/api/live?minutes=999')).json().buckets).toHaveLength(60);
  });

  test('the period series agrees with the headline numbers', async () => {
    const ann = await newKey('ann');
    const { id } = await store(ann, 'heron nesting season');
    await call(ann, 'recall_memories', { query: 'heron nesting' });
    await call(ann, 'recall_memories', { query: 'submarine cable' });

    const m = (await http('GET', '/api/metrics?days=1')).json();
    expect(m.series.bucket_ms).toBe(3_600_000);
    expect(m.series.buckets.reduce((a: number, b: any) => a + b.searches, 0)).toBe(2);
    expect(m.series.buckets.reduce((a: number, b: any) => a + b.hits, 0)).toBe(1);
    expect(m.top_recalled[0]).toMatchObject({ id, hits: 1 });
  });

  test('internal errors are recorded but their details are not sent to agents', async () => {
    const ann = await newKey('ann');
    const real = env.DB;
    env.DB = new Proxy(real, {
      get: (t, k) => k === 'prepare'
        ? (sql: string) => { if (sql.includes('INSERT INTO memories ')) throw new Error('secret table name'); return t.prepare(sql); }
        : (t as any)[k].bind(t),
    });
    await expect(store(ann, 'x')).rejects.toThrow(/^Internal error/);
    env.DB = real;
    const { results } = await real.prepare(`SELECT detail FROM events WHERE ok = 0`).all<{ detail: string }>();
    expect(results[0]!.detail).toContain('secret table name');
  });
});

test('the live socket refuses what it cannot serve', async () => {
  const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
  const socket = (headers: Record<string, string>) =>
    worker.fetch!(new Request('http://test/api/live/socket?minutes=30', { headers }), env, ctx);

  // A plain GET is not a WebSocket upgrade
  expect((await http('GET', '/api/live/socket')).status).toBe(426);
  // The key is still required
  expect((await http('GET', '/api/live/socket', undefined, null)).status).toBe(401);
  // With no hub bound, the dashboard is told to poll instead
  expect((await socket({ Upgrade: 'websocket', Authorization: 'Bearer admin-key' })).status).toBe(501);
  // A browser sends the key as a subprotocol; 501 rather than 401 means it was understood
  expect((await socket({ Upgrade: 'websocket', 'Sec-WebSocket-Protocol': 'live, live-key.YWRtaW4ta2V5' })).status).toBe(501);
  // A wrong key in the subprotocol still gets nowhere
  expect((await socket({ Upgrade: 'websocket', 'Sec-WebSocket-Protocol': 'live, live-key.bm90LXRoZS1rZXk' })).status).toBe(401);
});

test('dashboard script and expressions are valid JavaScript', async () => {
  const { text } = await http('GET', '/', undefined, null);
  const script = [...text.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)![1]!;
  expect(() => new Function(script)).not.toThrow();
  // Every binding the page relies on, including the chart SVG and its pointer handlers
  const attrs = /\s(x-text|x-show|x-html|:key|:class|:style|:title|:disabled|:[a-z][a-z0-9-]*|@[a-z.]+)="([^"]*)"/g;
  for (const [, attr, code] of text.matchAll(attrs)) {
    expect(() => new Function(attr!.startsWith('@') ? code! : `return (${code})`), code).not.toThrow();
  }
  expect(text).toContain('Live performance');
  expect(text).toContain('api/live');
});
