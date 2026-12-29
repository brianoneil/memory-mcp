import { readFileSync, readdirSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { getPlatformProxy } from 'wrangler';
import { parseMerges, runConsolidation } from '../src/consolidate.js';
import { deleteMemory, getMemory, recallMemories, storeMemory, updateMemory } from '../src/db.js';
import { applyProposal, listProposals, rejectProposal, undoProposal } from '../src/proposals.js';

let db: D1Database;
let dispose: () => Promise<void>;

beforeAll(async () => {
  const proxy = await getPlatformProxy<{ DB: D1Database }>({ configPath: 'test/wrangler.toml', persist: false });
  db = proxy.env.DB;
  dispose = proxy.dispose;
  for (const file of readdirSync('migrations').sort()) {
    const sql = readFileSync(`migrations/${file}`, 'utf8').replace(/--.*$/gm, '');
    // Split only where a new top-level statement starts, keeping trigger bodies whole
    for (const stmt of sql.split(/;\s*(?=CREATE|ALTER|$)/)) {
      if (stmt.trim()) await db.prepare(stmt).run();
    }
  }
});
afterAll(() => dispose());

beforeEach(async () => {
  for (const t of ['memories', 'memories_archive', 'consolidation_proposals', 'consolidation_runs']) {
    await db.prepare(`DELETE FROM ${t}`).run();
  }
  await add('a', { tags: ['x'], importance: 2, now: 100, metadata: { origin: 'chat' } });
  await add('b', { tags: ['y'], importance: 5, now: 200 });
  await add('c', { tags: ['z'], importance: 3, now: 300 });
});

const add = (id: string, o: { tags: string[]; importance: number; now: number; metadata?: Record<string, unknown> }) =>
  storeMemory(db, {
    id, agent_id: 'agent', content: `content ${id}`, summary: `summary ${id}`,
    memory_class: 'long_term', metadata: {}, ...o,
  });

const ai = (response: unknown) => ({ run: async () => ({ response }) }) as unknown as Ai;
const mergeAB = ai([{ sources: [1, 2], content: 'merged fact', summary: 'merged' }]);
const memoryIds = async () =>
  (await db.prepare(`SELECT id FROM memories ORDER BY id`).all<{ id: string }>()).results.map(r => r.id);
const propose = async () => {
  await runConsolidation(db, mergeAB, 'agent', 'manual');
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
  expect(await getMemory(db, r.merged_id!)).toMatchObject({
    content: 'merged fact', importance: 5, tags: ['x', 'y'], created_at: 100, memory_class: 'long_term',
    metadata: { origin: 'chat', consolidated_from: ['a', 'b'] },
  });
  expect(await memoryIds()).toEqual([r.merged_id, 'c'].sort());
  const [applied] = await listProposals(db, 'applied', null);
  expect(applied!.originals.map(o => o.content).sort()).toEqual(['content a', 'content b']);
});

test('undo restores the originals exactly, including search', async () => {
  const before = [await getMemory(db, 'a'), await getMemory(db, 'b')];
  const p = await propose();
  await applyProposal(db, p.id);
  expect(await undoProposal(db, p.id)).toEqual({ ok: true });
  expect([await getMemory(db, 'a'), await getMemory(db, 'b')]).toEqual(before);
  expect(await memoryIds()).toEqual(['a', 'b', 'c']);
  const search = (query: string) => recallMemories(db, { agent_id: 'agent', query, limit: 10 });
  expect((await search('content')).length).toBe(3);
  expect(await search('merged')).toEqual([]);
  expect((await undoProposal(db, p.id)).ok).toBe(false);
});

test('undo refuses if the merged memory was edited', async () => {
  const p = await propose();
  const r = await applyProposal(db, p.id);
  if (!r.ok) throw new Error(r.error);
  await updateMemory(db, r.merged_id!, { content: 'edited' }, Date.now() + 1);
  expect((await undoProposal(db, p.id)).ok).toBe(false);
  expect((await getMemory(db, r.merged_id!))!.content).toBe('edited');
});

test.each([
  ['edited', () => updateMemory(db, 'a', { content: 'newer' }, 999)],
  ['deleted', () => deleteMemory(db, 'a')],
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
  ['wrong fields (used to delete the whole group)', '[{"foo":1}]'],
  ['blank content', '[{"sources":[1,2],"content":" ","summary":"s"}]'],
  ['one source', '[{"sources":[1],"content":"c","summary":"s"}]'],
  ['unknown source', '[{"sources":[1,9],"content":"c","summary":"s"}]'],
  ['repeated source', '[{"sources":[1,1],"content":"c","summary":"s"}]'],
])('bad AI output is skipped: %s', async (_name, text) => {
  const r = await runConsolidation(db, ai(text), 'agent', 'manual');
  expect(r).toMatchObject({ status: 'completed', groups_skipped: 1, proposals: [] });
  expect(await memoryIds()).toEqual(['a', 'b', 'c']);
});

test('an empty array means nothing to merge', () => {
  expect(parseMerges('[]', 3)).toEqual([]);
});
