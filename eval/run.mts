// Scores recall, memory levels and consolidation against the frozen original. Run with `npm run eval`.
// `npm run eval -- --quick` skips LoCoMo and writes no results file: seconds instead of minutes.
import { writeFileSync } from 'node:fs';
import * as original from './baseline-db.ts';
import { memories, questions } from './dataset.ts';
import { Locomo, locomo, migrate, pool, setup } from './lib.ts';
import { PairKind, pairs } from './pairs.ts';
import { judge } from '../src/consolidate.ts';
import { storeMemory } from '../src/db.ts';
import { embedMissing } from '../src/embed.ts';
import { recall } from '../src/search.ts';
import type { Viewer } from '../src/types.ts';

const quick = process.argv.includes('--quick');
const tuningOnly = process.argv.includes('--tuning'); // for experiments: never loads the held-out conversations
const noExchange = process.argv.includes('--no-exchange'); // how much does storing the exchange matter?
const { db, baselineDb, ai, dispose } = await setup();
await Promise.all([migrate(db), migrate(baselineDb, '0003')]);

const viewer = (agent_id: string): Viewer => ({ agent_id, admin: false, can_share: false });
type Search = (agent: string, q: string, limit: number) => Promise<string[]>;
const before: Search = async (agent_id, query, limit) =>
  (await original.recallMemories(baselineDb, { agent_id, query, limit })).map(r => r.id);
const after: Search = async (agent, query, limit) => {
  const r = await recall(db, { viewer: viewer(agent), query, limit });
  return r.results.map(m => m.id);
};
/** Everything the agent is shown, including matches labelled as weak. */
const shown: Search = async (agent, query, limit) => {
  const r = await recall(db, { viewer: viewer(agent), query, limit });
  return [...r.results, ...(r.weak_matches ?? [])].map(m => m.id).slice(0, limit);
};

const pct = (n: number, d: number) => Math.round((n / d) * 1000) / 10;
const originalRow = (agent_id: string, id: string, text: string, importance: number, tags: string[], now: number) =>
  original.storeMemory(baselineDb, { id, agent_id, content: text, summary: text, tags, importance, memory_class: 'long_term', metadata: {}, now });

// ── 1. Hand-written set (used for tuning) ──
const realId = new Map<string, string>();
const name = new Map<string, string>();
let changedFactsFlagged = 0;
for (const [i, m] of memories.entries()) {
  await originalRow('hand', m.id, m.text, m.importance, m.tags ?? [], i + 1);
  const base = { content: m.text, summary: m.text, tags: m.tags ?? [], importance: m.importance, memory_class: 'long_term' as const, metadata: {}, scope: 'agent' as const, source: 'user_stated' as const };
  if (m.replaces) {
    // Would the agent have been told about the outdated fact? Ask in a scratch copy, before retiring it for real.
    const scratch = `scratch-${m.id}`;
    const oldText = memories.find(x => x.id === m.replaces)!.text;
    await storeMemory(db, viewer(scratch), { ...base, content: oldText, summary: oldText });
    await embedMissing(db, ai, 100);
    changedFactsFlagged += (await storeMemory(db, viewer(scratch), base)).similar?.length ? 1 : 0;
  }
  const r = await storeMemory(db, viewer('hand'), { ...base, supersedes: m.replaces ? [realId.get(m.replaces)!] : [] });
  realId.set(m.id, r.id);
  name.set(r.id, m.id);
}

await embedMissing(db, ai, 100);

async function scoreHand(search: Search) {
  const kinds: Record<string, { n: number; first: number; top5: number; stale: number; empty: number }> = {};
  for (const q of questions) {
    const ids = (await search('hand', q.q, 5)).map(id => name.get(id) ?? id);
    const k = (kinds[q.kind] ??= { n: 0, first: 0, top5: 0, stale: 0, empty: 0 });
    k.n++;
    if (q.want.includes(ids[0]!)) k.first++;
    if (ids.some(id => q.want.includes(id))) k.top5++;
    if (ids.some(id => q.stale?.includes(id))) k.stale++;
    if (ids.length === 0) k.empty++;
  }
  return kinds;
}

// ── 2. LoCoMo. Conversations 0-4 are for tuning; 5-9 are held out and must never influence it ──
const convs = quick ? [] : (await locomo()).slice(0, tuningOnly ? 5 : 10);
for (const [c, conv] of convs.entries()) {
  for (let i = 0; i < conv.facts.length; i += 50) {
    const rows = conv.facts.slice(i, i + 50);
    const add = (d: D1Database, extra: string, value: (f: (typeof rows)[0]) => string[]) => d.batch(rows.map(f => d.prepare(
      `INSERT INTO memories (id, agent_id, content, summary, created_at, updated_at${extra && `, ${extra}`}) VALUES (?, ?, ?, ?, ?, ?${extra && ', ?'})`
    ).bind(f.id, `locomo${c}`, f.text, f.text, f.at, f.at, ...value(f))));
    await Promise.all([add(baselineDb, '', () => []), noExchange ? add(db, '', () => []) : add(db, 'exchange', f => [f.exchange])]);
  }
}
while (await embedMissing(db, ai, 100)) { /* until done */ }

async function scoreLocomo(search: Search, set: [Locomo, number][]) {
  let n = 0, first = 0, top5 = 0, top10 = 0, mrr = 0;
  for (const [conv, c] of set) {
    const evidence = new Map(conv.facts.map(f => [f.id, f.evidence]));
    await pool(conv.questions, 8, async q => {
      const rank = (await search(`locomo${c}`, q.q, 10)).findIndex(id => evidence.get(id)!.some(e => q.evidence.includes(e)));
      n++;
      if (rank === 0) first++;
      if (rank >= 0 && rank < 5) top5++;
      if (rank >= 0) { top10++; mrr += 1 / (rank + 1); }
    });
  }
  return { questions: n, first: pct(first, n), top5: pct(top5, n), top10: pct(top10, n), mrr: Math.round((mrr / n) * 1000) / 1000 };
}

// ── 3. Importance levels: the right answer at each level, against off-topic importance-5 memories ──
async function scoreImportance() {
  const targets = questions.filter(q => q.kind === 'paraphrase' && q.want.length === 1);
  const out: Record<string, { before: number; after: number; with_weak_matches: number }> = {};
  for (let level = 1; level <= 5; level++) {
    let b = 0, a = 0, w = 0;
    await db.prepare(`UPDATE memories SET importance = 5 WHERE agent_id = 'hand'`).run();
    await baselineDb.prepare(`UPDATE memories SET importance = 5 WHERE agent_id = 'hand'`).run();
    for (const q of targets) {
      const want = q.want[0]!;
      const set = (d: D1Database, id: string, v: number) => d.prepare(`UPDATE memories SET importance = ? WHERE id = ?`).bind(v, id).run();
      await Promise.all([set(db, realId.get(want)!, level), set(baselineDb, want, level)]);
      const [rb, ra, rw] = await Promise.all([before('hand', q.q, 3), after('hand', q.q, 3), shown('hand', q.q, 3)]);
      if (rb.includes(want)) b++;
      if (ra.includes(realId.get(want)!)) a++;
      if (rw.includes(realId.get(want)!)) w++;
      await Promise.all([set(db, realId.get(want)!, 5), set(baselineDb, want, 5)]);
    }
    out[`importance ${level}`] = { before: pct(b, targets.length), after: pct(a, targets.length), with_weak_matches: pct(w, targets.length) };
  }
  // Equally relevant memories should come back in importance order
  const v = viewer('ties');
  for (const importance of [2, 5, 1, 4, 3]) {
    await db.prepare(`INSERT INTO memories (id, agent_id, content, summary, importance, created_at, updated_at) VALUES (?, 'ties', ?, ?, ?, 1, 1)`)
      .bind(`tie${importance}`, 'Notify the support team before each release', 'Notify the support team before each release', importance).run();
  }
  await embedMissing(db, ai, 100);
  const order = (await recall(db, { viewer: v, query: 'who should hear about a release', limit: 5 })).results.map(r => r.importance);
  return { found_in_top3: out, equal_relevance_order: order };
}

// ── 4. Consolidation judgement on labelled pairs ──
async function scoreReview() {
  const wrong: string[] = [];
  let correct = 0;
  await pool(pairs, 6, async p => {
    let got: PairKind | 'error';
    try {
      got = (await judge(ai, p.a, p.b)).relation;
    } catch { got = 'error'; }
    if (got === p.kind) correct++;
    else wrong.push(`${p.kind} -> ${got}: ${p.a} / ${p.b}`);
  });
  return { correct, total: pairs.length, wrong };
}

const tuning = convs.slice(0, 5).map((c, i): [Locomo, number] => [c, i]);
const heldOut = convs.slice(5).map((c, i): [Locomo, number] => [c, i + 5]);
const [handBefore, handAfter] = [await scoreHand(before), await scoreHand(after)];
const [tuneB, tuneA, heldB, heldA] = await Promise.all([
  scoreLocomo(before, tuning), scoreLocomo(after, tuning), scoreLocomo(before, heldOut), scoreLocomo(after, heldOut),
]);
// When there is no confident answer, do the labelled weak matches contain it?
const rescued: string[] = [];
let missed = 0;
for (const q of questions.filter(q => q.want.length)) {
  const r = await recall(db, { viewer: viewer('hand'), query: q.q, limit: 5 });
  if (r.results.length) continue;
  missed++;
  if (r.weak_matches?.some(m => q.want.includes(name.get(m.id)!))) rescued.push(q.q);
}
const importance = await scoreImportance();
const review = await scoreReview();
await dispose();

if (!quick && !tuningOnly) console.log('\nLoCoMo HELD-OUT (5 conversations, never used for tuning), %');
if (!quick && !tuningOnly) console.table({ before: heldB, after: heldA });
if (!quick) console.log('LoCoMo tuning conversations, %');
if (!quick) console.table({ before: tuneB, after: tuneA });
console.log('Hand-written questions, top 5 (for "none", empty is the right answer)');
console.table(Object.fromEntries(Object.keys(handAfter).flatMap(k => [[`${k} before`, handBefore[k]], [`${k} after`, handAfter[k]]])));
console.log('Right answer in top 3 when everything else is importance 5, %');
console.table(importance.found_in_top3);
console.log('Equal relevance, returned in importance order:', importance.equal_relevance_order.join(' '));
console.log(`Unanswered questions rescued by weak matches: ${rescued.length}/${missed}`, rescued);
console.log(`Changed facts flagged on store: ${changedFactsFlagged}/${memories.filter(m => m.replaces).length}`);
console.log(`Duplicate/conflict/related judged correctly: ${review.correct}/${review.total}`, review.wrong);

if (!quick && !tuningOnly && !noExchange) writeFileSync('eval/results.json', JSON.stringify({
  locomo_held_out: { before: heldB, after: heldA }, locomo_tuning: { before: tuneB, after: tuneA },
  hand: { before: handBefore, after: handAfter }, importance, rescued_by_weak_matches: `${rescued.length}/${missed}`, changed_facts_flagged: changedFactsFlagged, review,
}, null, 2) + '\n');

// Regression floors, a little under the measured scores
const failures = [
  !quick && !tuningOnly && !noExchange && heldA.top5 < 88 && 'held-out top 5 below 88%',
  handAfter.paraphrase!.top5 < 25 && 'paraphrases below 25/30',
  missed - rescued.length > 2 && 'more than 2 answerable questions got neither a result nor a useful weak match',
  handAfter.none!.empty < 8 && 'answers questions it has no memory for',
  handAfter.changed!.stale > 0 && 'returned an outdated fact',
  review.correct < 23 && 'consolidation judgement below 23/26',
].filter(Boolean);
if (failures.length) { console.error('FAILED:', failures.join('; ')); process.exit(1); }
