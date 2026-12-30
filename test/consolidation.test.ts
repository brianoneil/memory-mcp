import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { Relation, runConsolidation } from '../src/consolidate.js';
import { deleteMemory, getMemory, updateMemory } from '../src/db.js';
import { embedMissing } from '../src/embed.js';
import { applyProposal, listProposals, rejectProposal, undoProposal } from '../src/proposals.js';
import { recall } from '../src/search.js';
import { Scope, Viewer } from '../src/types.js';
import { clear, fakeAi, openDb } from './helpers.js';

let db: D1Database;
let dispose: () => Promise<void>;
beforeAll(async () => { ({ db, dispose } = await openDb()); });
afterAll(() => dispose());

const me: Viewer = { agent_id: 'agent', admin: false, can_share: false };

beforeEach(async () => {
  await clear(db);
  await add('a', { tags: ['x'], importance: 2, now: 100, metadata: { origin: 'chat' } });
  await add('b', { tags: ['y'], importance: 5, now: 200 });
  await add('c', { tags: ['z'], importance: 3, now: 300 });
});

const add = (id: string, o: { tags?: string[]; importance?: number; now: number; metadata?: object; scope?: Scope; scope_id?: string; agent?: string }) =>
  db.prepare(
    `INSERT INTO memories (id, agent_id, content, summary, tags, importance, metadata, created_at, updated_at, scope, scope_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(id, o.agent ?? 'agent', `the office coffee machine is on floor ${id}`, `office coffee machine floor ${id}`, JSON.stringify(o.tags ?? []), o.importance ?? 3,
    JSON.stringify(o.metadata ?? {}), o.now, o.now, o.scope ?? 'agent', o.scope_id ?? '').run();

const pairIs = (x: string, y: string, relation: Relation) => (older: string, newer: string): Relation =>
  [older, newer].every(t => t.endsWith(`floor ${x}`) || t.endsWith(`floor ${y}`)) ? relation : 'related';
const mergeAB = fakeAi(pairIs('a', 'b', 'duplicate'));
const conflictAB = fakeAi(pairIs('a', 'b', 'conflict'));
const memoryIds = async () =>
  (await db.prepare(`SELECT id FROM memories ORDER BY id`).all<{ id: string }>()).results.map(r => r.id);
const propose = async (ai = mergeAB) => {
  const r = await runConsolidation(db, ai, 'agent', 'manual');
  expect(r.ai_errors).toEqual([]);
  return (await listProposals(db, 'pending', 'agent'))[0]!;
};

test('a run only proposes; memories are untouched', async () => {
  const p = await propose();
  expect(p.originals.map(o => o.id).sort()).toEqual(['a', 'b']);
  expect(await memoryIds()).toEqual(['a', 'b', 'c']);
});

test('dry run saves nothing', async () => {
  const r = await runConsolidation(db, mergeAB, 'agent', 'manual', true);
  expect(r.proposals).toHaveLength(1);
  expect(await listProposals(db, 'pending', null)).toEqual([]);
  expect((await db.prepare(`SELECT * FROM consolidation_runs`).all()).results).toEqual([]);
});

test('applying archives originals and keeps provenance', async () => {
  const p = await propose();
  const r = await applyProposal(db, p.id);
  if (!r.ok) throw new Error(r.error);
  expect(await getMemory(db, me, r.merged_id!)).toMatchObject({
    content: 'merged fact', source: 'consolidated', scope: 'agent', importance: 5, tags: ['x', 'y'], created_at: 100, memory_class: 'long_term',
    metadata: { origin: 'chat', consolidated_from: ['a', 'b'] },
  });
  expect(await memoryIds()).toEqual([r.merged_id, 'c'].sort());
  const [applied] = await listProposals(db, 'applied', null);
  expect(applied!.originals.map(o => o.content).sort()).toEqual(['the office coffee machine is on floor a', 'the office coffee machine is on floor b']);
});

test('undo restores the originals exactly, including search', async () => {
  const before = [await getMemory(db, me, 'a'), await getMemory(db, me, 'b')];
  const p = await propose();
  await applyProposal(db, p.id);
  expect(await undoProposal(db, p.id)).toEqual({ ok: true });
  expect([await getMemory(db, me, 'a'), await getMemory(db, me, 'b')]).toEqual(before);
  expect(await memoryIds()).toEqual(['a', 'b', 'c']);
  await embedMissing(db, mergeAB);
  const search = async (query: string) => (await recall(db, { viewer: me, query, limit: 10 })).results.map(r => r.id);
  expect((await search('office coffee machine')).sort()).toEqual(['a', 'b', 'c']);
  expect(await search('merged fact')).not.toContain((await listProposals(db, 'undone', null))[0]!.merged_id);
  expect((await undoProposal(db, p.id)).ok).toBe(false);
});

test('a merge keeps the original words of both, and undo gives each its own back', async () => {
  await db.batch([['a', 'Ann: coffee is on A'], ['b', 'Bob: no, it is on B']].map(([id, words]) => db.prepare(`UPDATE memories SET exchange = ? WHERE id = ?`).bind(words, id)));
  const p = await propose();
  const r = await applyProposal(db, p.id);
  if (!r.ok) throw new Error(r.error);
  const { exchange } = (await getMemory(db, me, r.merged_id!))!;
  expect(exchange).toContain('coffee is on A');
  expect(exchange).toContain('it is on B');
  await undoProposal(db, p.id);
  expect([(await getMemory(db, me, 'a'))!.exchange, (await getMemory(db, me, 'b'))!.exchange]).toEqual(['Ann: coffee is on A', 'Bob: no, it is on B']);
});

test('undo refuses if the merged memory was edited', async () => {
  const p = await propose();
  const r = await applyProposal(db, p.id);
  if (!r.ok) throw new Error(r.error);
  await updateMemory(db, me, r.merged_id!, { content: 'edited' });
  expect((await undoProposal(db, p.id)).ok).toBe(false);
  expect((await getMemory(db, me, r.merged_id!))!.content).toBe('edited');
});

test.each([
  ['edited', () => updateMemory(db, me, 'a', { content: 'newer' })],
  ['deleted', () => deleteMemory(db, me, 'a')],
])('will not apply when a source was %s', async (_name, change) => {
  const p = await propose();
  await change();
  const before = await memoryIds();
  expect(await applyProposal(db, p.id)).toMatchObject({ ok: false, error: expect.stringContaining('changed') });
  expect(await memoryIds()).toEqual(before);
});

test('concurrent applies merge once', async () => {
  const p = await propose();
  const results = await Promise.all([applyProposal(db, p.id), applyProposal(db, p.id)]);
  expect(results.filter(r => r.ok)).toHaveLength(1);
  expect(await memoryIds()).toHaveLength(2);
});

test('rejecting keeps originals; pending sources are not proposed twice', async () => {
  const p = await propose();
  expect((await runConsolidation(db, mergeAB, 'agent', 'manual')).proposals).toEqual([]);
  expect(await rejectProposal(db, p.id)).toEqual({ ok: true });
  expect((await applyProposal(db, p.id)).ok).toBe(false);
  expect(await memoryIds()).toEqual(['a', 'b', 'c']);
});

test.each([
  ['no JSON', 'sorry'],
  ['wrong shape', [{ foo: 1 }]],
  ['blank content', { content: ' ', summary: 's' }],
  ['missing summary', { content: 'c' }],
])('bad merge text is dropped: %s', async (_name, text) => {
  const r = await runConsolidation(db, fakeAi(pairIs('a', 'b', 'duplicate'), text), 'agent', 'manual');
  expect(r).toMatchObject({ status: 'completed', failures: 1, proposals: [] });
  expect(await memoryIds()).toEqual(['a', 'b', 'c']);
});

test('an unusable verdict is dropped', async () => {
  const r = await runConsolidation(db, fakeAi(() => 'banana' as Relation), 'agent', 'manual');
  expect(r).toMatchObject({ status: 'completed', pairs_judged: 3, failures: 3, proposals: [] });
});

test('three-way duplicates become one suggestion, and no memory is in two', async () => {
  const all = await runConsolidation(db, fakeAi(() => 'duplicate'), 'agent', 'manual', true);
  expect(all.proposals.map(p => p.sources.length)).toEqual([3]);
  const conflicts = await runConsolidation(db, fakeAi(() => 'conflict'), 'agent', 'manual', true);
  expect(conflicts.proposals).toHaveLength(1);
});

test('a conflict retires the older fact, and can be undone', async () => {
  const p = await propose(conflictAB);
  expect(p).toMatchObject({ kind: 'supersede', reason: expect.stringContaining('90%') });
  expect(p.sources.map(s => s.id)).toEqual(['a', 'b']); // a is older
  expect(await applyProposal(db, p.id)).toEqual({ ok: true });
  expect((await applyProposal(db, p.id)).ok).toBe(false);
  expect((await getMemory(db, me, 'a'))!.superseded_by).toBe('b');
  const visible = async () => (await recall(db, { viewer: me, limit: 10 })).results.map(r => r.id).sort();
  expect(await visible()).toEqual(['b', 'c']);
  expect(await undoProposal(db, p.id)).toEqual({ ok: true });
  expect(await visible()).toEqual(['a', 'b', 'c']);
});

test('a rejected suggestion does not come back until a memory changes', async () => {
  await rejectProposal(db, (await propose()).id);
  expect((await runConsolidation(db, mergeAB, 'agent', 'manual')).proposals).toEqual([]);
  await updateMemory(db, me, 'a', { importance: 4 });
  expect((await runConsolidation(db, mergeAB, 'agent', 'manual')).proposals).toHaveLength(1);
});

test('never groups memories from different agents or levels', async () => {
  await clear(db);
  await add('a', { now: 1 });
  await add('b', { now: 2, scope: 'shared' });
  await add('d', { now: 3, scope: 'project', scope_id: 'p1' });
  await add('e', { now: 4, agent: 'other' });
  const r = await runConsolidation(db, mergeAB, null, 'manual');
  expect(r).toMatchObject({ memories_reviewed: 4, pairs_judged: 0 });
});
