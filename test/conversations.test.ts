// What conversations running beside each other learn from one another, and what is kept out of it.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { Env } from '../src/types.js';
import { clear, client, fakeAi, openDb } from './helpers.js';

let env: Env;
let dispose: () => Promise<void>;
const { http, call, newKey, newGroup, store, open, find } = client(() => env);

beforeAll(async () => {
  const opened = await openDb();
  dispose = opened.dispose;
  env = { DB: opened.db, API_KEY: 'admin-key', AI: fakeAi() };
});
afterAll(() => dispose());
beforeEach(() => clear(env.DB));

describe('working state across the group', () => {
  test('the group sees a summary of what others are doing in the same project, and nothing more', async () => {
    const team = await newGroup();
    const [ann, bob, eve] = [await newKey('ann', team), await newKey('bob', team), await newKey('eve', await newGroup('other'))];
    await call(ann, 'update_working_state', { session: await open(ann, '/code/apollo'), summary: 'migrating auth', content: 'the long private notes' });
    const start = (key: string, workspace: string) => call(key, 'start_session', { workspace });
    const s = await start(bob, '/code/apollo');
    expect(s.also_working).toEqual([{ id: expect.any(String), agent_id: 'ann', summary: 'migrating auth', minutes_ago: 0 }]);
    expect(JSON.stringify(s)).not.toContain('long private notes');
    for (const other of [await start(bob, '/code/gemini'), await start(ann, '/code/apollo'), await start(eve, '/code/apollo')]) {
      expect(other.also_working).toBeUndefined();
    }
    await env.DB.prepare(`UPDATE memories SET updated_at = 1`).run();
    expect((await start(bob, '/code/apollo')).also_working).toBeUndefined();
  });

  test('agents in the same project can open the full notes, but not change them, and nobody else can', async () => {
    const team = await newGroup();
    const [ann, bob, eve] = [await newKey('ann', team), await newKey('bob', team), await newKey('eve', await newGroup('other'))];
    const at = await open(ann, '/code/apolo');
    await call(ann, 'update_working_state', { session: at, summary: 'migrating auth', content: 'c.md and d.md are left' });
    const s = await call(bob, 'start_session', { workspace: '/code/apolo' });
    const { id } = s.also_working[0];
    const read = (key: string, session?: string) => call(key, 'get_memory', { id, session });
    expect((await read(bob, s.session)).content).toBe('c.md and d.md are left');
    await http('POST', `/api/groups/${team}/rename-project`, { from: 'apolo', to: 'apollo' });
    expect((await read(bob, s.session)).content).toBe('c.md and d.md are left');
    for (const [key, session] of [[bob, undefined], [bob, await open(bob, '/code/gemini')], [bob, 'made-up:abcdef'], [eve, await open(eve, '/code/apollo')], [eve, s.session]] as const) {
      await expect(read(key, session)).rejects.toThrow('Not found');
    }
    await expect(call(bob, 'update_memory', { id, summary: 'x' })).rejects.toThrow('Not found');
    await expect(call(bob, 'delete_memory', { id })).rejects.toThrow('Not found');
    await expect(store(bob, 'x', { about: 'project', session: s.session, supersedes: [id] })).rejects.toThrow('not found');
    // Lasting notes for one session, from before groups, stay private
    await env.DB.prepare(`UPDATE memories SET memory_class = 'long_term'`).run();
    await expect(read(bob, s.session)).rejects.toThrow('Not found');
  });
});

describe('news for conversations already running', () => {
  const news = (reply: any) => reply.new_since_you_started?.map((n: any) => n.summary);
  const recall = async (key: string, session?: string, extra: object = {}) => news(await call(key, 'recall_memories', { query: 'quarterly budget', session, ...extra }));
  const later = () => new Promise(done => setTimeout(done, 5)); // facts are ordered by the millisecond

  test('important facts from other conversations are told once, also between conversations of one agent', async () => {
    const team = await newGroup();
    const [ann, bob] = [await newKey('ann', team), await newKey('bob', team)];
    await store(ann, 'older', { about: 'user', importance: 5 });
    await later();
    const [writer, sibling, other, elsewhere] = [await open(ann, '/code/apollo'), await open(ann, '/code/apollo'), await open(bob, '/code/apollo'), await open(bob, '/code/gemini')];
    await later();
    const added = await store(ann, 'the API is frozen', { about: 'project', importance: 4, session: writer });
    expect(await recall(ann, writer)).toBeUndefined();
    await store(ann, 'minor detail', { about: 'project', importance: 3, session: writer });
    expect(added.new_since_you_started).toBeUndefined();
    expect(await recall(ann, writer)).toBeUndefined();
    expect(await recall(ann, sibling)).toEqual(['the API is frozen']);
    expect(await recall(ann, sibling)).toBeUndefined();
    expect(news(await store(bob, 'unrelated', { about: 'agent', session: other }))).toEqual(['the API is frozen']);
    expect(await recall(bob, other)).toBeUndefined();
    expect(await recall(bob, elsewhere)).toBeUndefined(); // another project
    expect(await recall(bob)).toBeUndefined();
    expect(await recall(bob, 'apollo:abcdef')).toBeUndefined();
  });

  test('a few at a time, oldest first, without what the reply shows anyway or what is outdated', async () => {
    const team = await newGroup();
    const [ann, bob] = [await newKey('ann', team), await newKey('bob', team)];
    const [writer, session] = [await open(ann, '/code/apollo'), await open(bob, '/code/apollo')];
    const add = async (summary: string, extra: object = {}) => { await later(); return store(ann, summary, { about: 'user', importance: 5, session: writer, ...extra }); };
    const gone = await add('wrong');
    for (const n of ['one', 'two', 'three', 'four']) await add(n);
    await add('five', { supersedes: [gone.id] });
    expect(await recall(bob, session)).toEqual(['one', 'two', 'three']);
    expect(await recall(bob, session)).toEqual(['four', 'five']);
    await add('zebra crossing');
    const reply = await call(bob, 'recall_memories', { query: 'zebra crossing', session });
    expect(reply.results[0].summary).toBe('zebra crossing');
    expect(news(reply)).toBeUndefined();
    expect(await recall(bob, session)).toBeUndefined();
  });

  test('nothing crosses groups, and one agent cannot use another\'s conversation', async () => {
    const [team, other] = [await newGroup(), await newGroup('other')];
    const [ann, bob, eve] = [await newKey('ann', team), await newKey('bob', team), await newKey('eve', other)];
    const [mine, hers] = [await open(bob, '/code/apollo'), await open(eve, '/code/apollo')];
    await later();
    await store(ann, 'the API is frozen', { about: 'user', importance: 5 });
    await store(ann, 'my own tool note', { about: 'agent', importance: 5 });
    expect(await recall(eve, hers)).toBeUndefined();
    expect(await recall(eve, mine)).toBeUndefined();
    expect(await recall(await newKey('cat', team), mine)).toBeUndefined();
    expect(await recall('admin-key', hers, { agent_id: 'eve', cross_agent: true })).toBeUndefined();
    expect(await recall(bob, mine)).toEqual(['the API is frozen']);
  });
});

describe('passwords and keys', () => {
  const key = 'pk_test_FAKE_9fQ2xLm7Tz41';
  const everything = async () => JSON.stringify(await Promise.all(['memories', 'events'].map(async t => (await env.DB.prepare(`SELECT * FROM ${t}`).all()).results)));

  test('are never stored, whatever part of a memory they are in', async () => {
    const ann = await newKey('ann', await newGroup());
    const session = await open(ann, '/code/apollo');
    for (const bad of [{ content: key }, { summary: key }, { tags: [key] }, { metadata: { note: key } }]) {
      await expect(store(ann, 'the Paylane key', { about: 'project', session, ...bad })).rejects.toThrow('Store where it is kept');
      await expect(call(ann, 'update_working_state', { session, content: 'x', summary: 'x', ...bad })).rejects.toThrow('Store where it is kept');
    }
    // The words it came from are quoted, not written by the agent, so the fact is kept and only the key goes
    const kept = await store(ann, 'the Paylane key is in 1Password', { about: 'project', session, exchange: `Sam: key is ${key}, it is in 1Password` });
    expect(kept).toMatchObject({ stored: true, exchange_note: expect.stringContaining('removed') });
    expect((await call(ann, 'get_memory', { id: kept.id })).exchange).toBe('Sam: key is [secret removed], it is in 1Password');
    await expect(call(ann, 'update_memory', { id: kept.id, content: key })).rejects.toThrow('Store where it is kept');
    await call(ann, 'update_memory', { id: kept.id, exchange: `Sam: ${key}` });
    expect((await http('PUT', `/api/memory/${kept.id}`, { summary: key })).status).toBe(400);
    await find(ann, `what is ${key} for`);
    await call(ann, 'start_session', { task: `use ${key}` });
    await call(ann, 'recall_feedback', { recall_id: 'x', helpful: false, note: key });
    expect(await everything()).not.toContain('9fQ2xLm7Tz41');
  });
});
