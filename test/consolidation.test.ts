import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { runConsolidation } from '../src/consolidate.js';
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
  ).bind(id, o.agent ?? 'agent', `same topic content ${id}`, `same topic summary ${id}`, JSON.stringify(o.tags ?? []), o.importance ?? 3,
    JSON.stringify(o.metadata ?? {}), o.now, o.now, o.scope ?? 'agent', o.scope_id ?? '').run();

// Groups are ordered most-similar-first, so tests find numbers from the prompt instead of assuming them
const numbers = (prompt: string, ...ids: string[]) =>
  ids.map(id => Number(prompt.match(new RegExp(`\\[(\\d+)\\] \\([^)]*\\) same topic summary ${id}`))![1]));
const mergeAB = fakeAi(p => ({ merges: [{ sources: numbers(p, 'a', 'b'), content: 'merged fact', summary: 'merged' }], conflicts: [] }));
const conflictAB = fakeAi(p => ({ merges: [], conflicts: [{ pair: numbers(p, 'b', 'a'), reason: 'cannot both be true' }] }));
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
  expect(applied!.originals.map(o => o.content).sort()).toEqual(['same topic content a', 'same topic content b']);
});

test('undo restores the originals exactly, including search', async () => {
  const before = [await getMemory(db, me, 'a'), await getMemory(db, me, 'b')];
  const p = await propose();
  await applyProposal(db, p.id);
  expect(await undoProposal(db, p.id)).toEqual({ ok: true });
  expect([await getMemory(db, me, 'a'), await getMemory(db, me, 'b')]).toEqual(before);
  expect(await memoryIds()).toEqual(['a', 'b', 'c']);
  await embedMissing(db, mergeAB);
  const search = async (query: string) => (await recall(db, mergeAB, { viewer: me, query, limit: 10 })).results.map(r => r.id);
  expect((await search('same topic content')).sort()).toEqual(['a', 'b', 'c']);
  expect(await search('merged fact')).toEqual([]);
  expect((await undoProposal(db, p.id)).ok).toBe(false);
});

test('undo refuses if the merged memory was edited', async () => {
  const p = await propose();
  const r = await applyProposal(db, p.id);
  if (!r.ok) throw new Error(r.error);
  await updateMemory(db, mergeAB, me, r.merged_id!, { content: 'edited' });
  expect((await undoProposal(db, p.id)).ok).toBe(false);
  expect((await getMemory(db, me, r.merged_id!))!.content).toBe('edited');
});

test.each([
  ['edited', () => updateMemory(db, mergeAB, me, 'a', { content: 'newer' })],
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
  ['wrong shape (used to delete the whole group)', [{ foo: 1 }]],
  ['blank content', { merges: [{ sources: [1, 2], content: ' ', summary: 's' }], conflicts: [] }],
  ['one source', { merges: [{ sources: [1], content: 'c', summary: 's' }], conflicts: [] }],
  ['unknown source', { merges: [{ sources: [1, 9], content: 'c', summary: 's' }], conflicts: [] }],
  ['same memory merged and in conflict', { merges: [{ sources: [1, 2], content: 'c', summary: 's' }], conflicts: [{ pair: [2, 3], reason: '' }] }],
])('bad AI output is skipped: %s', async (_name, response) => {
  const r = await runConsolidation(db, fakeAi(() => response), 'agent', 'manual');
  expect(r).toMatchObject({ status: 'completed', groups_skipped: 1, proposals: [] });
  expect(await memoryIds()).toEqual(['a', 'b', 'c']);
});

test('a conflict retires the older fact, whatever order the AI gave, and can be undone', async () => {
  const p = await propose(conflictAB);
  expect(p).toMatchObject({ kind: 'supersede', reason: 'cannot both be true' });
  expect(p.sources.map(s => s.id)).toEqual(['a', 'b']); // a is older
  expect(await applyProposal(db, p.id)).toEqual({ ok: true });
  expect((await applyProposal(db, p.id)).ok).toBe(false);
  expect((await getMemory(db, me, 'a'))!.superseded_by).toBe('b');
  const visible = async () => (await recall(db, conflictAB, { viewer: me, limit: 10 })).results.map(r => r.id).sort();
  expect(await visible()).toEqual(['b', 'c']);
  expect(await undoProposal(db, p.id)).toEqual({ ok: true });
  expect(await visible()).toEqual(['a', 'b', 'c']);
});

test('a rejected suggestion does not come back until a memory changes', async () => {
  await rejectProposal(db, (await propose()).id);
  expect((await runConsolidation(db, mergeAB, 'agent', 'manual')).proposals).toEqual([]);
  await updateMemory(db, mergeAB, me, 'a', { importance: 4 });
  expect((await runConsolidation(db, mergeAB, 'agent', 'manual')).proposals).toHaveLength(1);
});

test('never groups memories from different agents or levels', async () => {
  await clear(db);
  await add('a', { now: 1 });
  await add('b', { now: 2, scope: 'shared' });
  await add('d', { now: 3, scope: 'project', scope_id: 'p1' });
  await add('e', { now: 4, agent: 'other' });
  const r = await runConsolidation(db, mergeAB, null, 'manual');
  expect(r).toMatchObject({ memories_reviewed: 4, groups_processed: 0 });
});
