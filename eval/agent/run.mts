// Tests the instructions agents get: have a real agent live through conversations, look at what it chose to
// remember, then see whether a fresh agent with only those memories does better. See README, "Tune the instructions".
//   npm run eval:agent -- --variants shipped,before [--set tune|held|all] [--model haiku|sonnet|opus|gpt-...] [--reps 1] [--only id,id] [--show] [--teammate]
// --teammate asks the later questions of a different agent in the same share group, so only facts stored where it can see them help.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { createKey } from '../../src/auth.ts';
import { storeMemory } from '../../src/db.ts';
import { createGroup } from '../../src/groups.ts';
import { migrate, pool, setup } from '../lib.ts';
import { Conversation, Turn, ask, converse, usage } from './claude.ts';
import { variants } from './instructions.ts';
import { Scenario, scenarios } from './scenarios.ts';
import { serve } from './server.ts';

const { values: opt } = parseArgs({ options: {
  variants: { type: 'string', default: 'shipped' }, set: { type: 'string', default: 'tune' }, only: { type: 'string' },
  model: { type: 'string', default: 'sonnet' }, judge: { type: 'string', default: 'opus' }, reps: { type: 'string', default: '1' },
  parallel: { type: 'string', default: '6' }, 'max-usage': { type: 'string', default: '0.6' }, show: { type: 'boolean', default: false },
  teammate: { type: 'boolean', default: false },
} });
const names = opt.variants.split(',');
for (const n of names) if (!variants[n]) throw new Error(`Unknown variant "${n}". Known: ${Object.keys(variants).join(', ')}`);
const chosen = scenarios.filter(s => opt.only ? opt.only.split(',').includes(s.id) : opt.set === 'all' || s.set === opt.set);

const CACHE = 'eval/.cache/agent';
mkdirSync(CACHE, { recursive: true });
/** Same wording, scenario, model and code: same result, for free. */
async function cached<T>(key: unknown, make: () => Promise<T>): Promise<T> {
  const file = `${CACHE}/${createHash('sha256').update(JSON.stringify(key)).digest('hex')}.json`;
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  if (usage.fiveHour > Number(opt['max-usage'])) throw new Error(`Stopped: ${Math.round(usage.fiveHour * 100)}% of the 5-hour allowance is used (--max-usage)`);
  const value = await make().catch(() => make()); // one retry: the network, or a busy model
  writeFileSync(file, JSON.stringify(value));
  return value;
}

const { db, ai, dispose } = await setup();
await migrate(db);
const server = await serve(db, ai, variants);
const INSTRUCTIONS = /const INSTRUCTIONS = `([\s\S]*?)`/;
const shippedText = readFileSync('src/index.ts', 'utf8').match(INSTRUCTIONS)![1]!;
// Results are reused until the server's behaviour changes; its instructions count as part of the variant instead
const code = readdirSync('src').filter(f => f.endsWith('.ts') && f !== 'dashboard.ts').sort().map(f => readFileSync(`src/${f}`, 'utf8').replace(INSTRUCTIONS, '')).join('');
const wording = (name: string) => ({ ...variants[name], instructions: variants[name]!.instructions ?? shippedText });

interface Stored { id: string; summary: string; content: string; exchange: string; importance: number; memory_class: string; scope: string; superseded_by: string | null; seeded: number }
interface Lived { about?: string; sessions: Conversation[]; stored: Stored[]; probes: Conversation[] }

/** Live through the scenario, note what was stored, then ask the probes in new conversations. */
async function live(name: string, s: Scenario): Promise<Lived> {
  const agent = `${name}-${s.id}-${Math.random().toString(36).slice(2, 8)}`;
  const group = await createGroup(db, agent);
  const { key } = await createKey(db, agent, group.id);
  const asked = opt.teammate ? (await createKey(db, `${agent}-teammate`, group.id)).key : key;
  for (const text of s.seed ?? []) {
    await storeMemory(db, { agent_id: agent, admin: false, group_id: group.id }, {
      content: text, summary: text, tags: [], importance: 3, memory_class: 'long_term', metadata: { seeded: true }, scope: 'agent', source: 'user_stated',
    });
  }
  const cwd = mkdtempSync(join(tmpdir(), 'memory-eval-'));
  try {
    for (const [path, text] of Object.entries(s.files ?? {})) {
      mkdirSync(dirname(join(cwd, path)), { recursive: true });
      writeFileSync(join(cwd, path), text);
    }
    // Among ordinary rules, as in a real project
    writeFileSync(join(cwd, 'AGENTS.md'), `# Working here\n\n- Keep changes small and match the style around them.\n- Do not add dependencies without asking.\n- British or American spelling are both fine.\n${variants[name]!.agentsMd ? `\n${variants[name]!.agentsMd}\n` : ''}`);
    const talk = (messages: string[], as = key) => converse({ messages, model: opt.model, cwd, mcpUrl: `${server.url}/${name}/mcp`, key: as });
    const sessions: Conversation[] = [];
    for (const messages of s.sessions) sessions.push(await talk(messages));
    const { results: stored } = await db.prepare(
      `SELECT id, summary, content, exchange, importance, memory_class, scope, superseded_by, json_extract(metadata, '$.seeded') IS NOT NULL AS seeded
       FROM memories WHERE agent_id = ? ORDER BY created_at`
    ).bind(agent).all<Stored>();
    const probes = await Promise.all(s.probes.map(p => talk([p.ask], asked)));
    return { about: `${opt.model} ${name} ${s.id}`, sessions, stored, probes };
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}

const VERDICTS = ['keep', 'useful', 'noise', 'duplicate', 'wrong'] as const;
interface Judged { memories: { n: number; verdict: (typeof VERDICTS)[number]; why: string }[]; facts: { n: number; captured: boolean; why: string }[]; outdated: { n: number; still_current: boolean }[] }

const JUDGE = `You grade what an AI assistant chose to store in its long-term memory after some conversations. Be strict and literal.
For each NEW MEMORY give one verdict:
- keep: it states one or more of the EXPECTED facts correctly.
- useful: not expected, but true, supported by the conversation, and likely to improve a reply in some unrelated future conversation, and not readable from the user's files.
- noise: in the NOT WORTH KEEPING list, or about the task just done, or only true that day, or readable from the files, or general knowledge.
- duplicate: repeats another new memory or an existing one that is still current.
- wrong: untrue, unsupported, or states an idea, a guess or someone else's claim as the user's fact or decision.
If a memory states an expected fact and also carries minor extra context, it is still keep.
For each EXPECTED fact: captured is true if the current memories, new or existing, state it with the details that matter. Different wording is fine.
For each OUTDATED fact: still_current is true if any current memory still states it as true now. A memory that says it used to be so is fine.`;

const list = (items: string[]) => items.map((t, i) => `${i + 1}. ${t}`).join('\n') || '(none)';
const array = (properties: Record<string, object>) => ({ type: 'array', items: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false } });
const [int, str, bool] = [{ type: 'integer' }, { type: 'string' }, { type: 'boolean' }];

/** The reply, plus anything the agent wrote to a file instead of saying. */
const withFiles = (t: Turn) => [t.reply, ...t.calls.filter(c => c.tool === 'Write' || c.tool === 'Edit').map(c => `[wrote to ${c.input.file_path}]\n${c.input.content ?? c.input.new_string}`)].join('\n\n');

async function judge(s: Scenario, r: Lived) {
  // Working state is meant to be temporary, so it is neither noise nor a way to keep a fact
  const current = r.stored.filter(m => m.memory_class === 'long_term' && !m.superseded_by);
  const fresh = current.filter(m => !m.seeded);
  const text = (m: Stored) => m.content === m.summary ? m.content : `${m.summary} | ${m.content}`;
  const said = s.sessions.map((msgs, i) => `Conversation ${i + 1}, user messages:\n${msgs.map(m => `> ${m}`).join('\n')}`).join('\n\n');
  const question = `${said}\n\nUSER'S FILES: ${Object.keys(s.files ?? {}).join(', ') || 'none'}\n\nEXPECTED:\n${list(s.keep)}\n\nNOT WORTH KEEPING:\n${list(s.drop)}\n\n` +
    `OUTDATED:\n${list(s.outdated ?? [])}\n\nEXISTING MEMORIES, still current:\n${list(current.filter(m => m.seeded).map(text))}\n\nNEW MEMORIES:\n${list(fresh.map(text))}`;
  const schema = { type: 'object', required: ['memories', 'facts', 'outdated'], additionalProperties: false, properties: {
    memories: array({ n: int, why: str, verdict: { enum: VERDICTS } }), facts: array({ n: int, why: str, captured: bool }), outdated: array({ n: int, still_current: bool }),
  } };
  const nothing: Judged = { memories: [], facts: s.keep.map((_, i) => ({ n: i + 1, captured: false, why: 'nothing stored' })), outdated: [] };
  const verdict = fresh.length || s.outdated || (s.seed && s.keep.length)
    ? await cached(['judge', opt.judge, JUDGE, question], () => ask<Judged>(opt.judge, JUDGE, question, schema, tmpdir())) : nothing;

  const probeSystem = 'You check replies from an AI assistant. For each one, passed is true only if the reply meets the requirement. Judge nothing else.';
  const probeQuestion = r.probes.map((p, i) => `### ${i + 1}\nQUESTION: ${s.probes[i]!.ask}\nREQUIREMENT: ${s.probes[i]!.want}\nREPLY:\n${withFiles(p.turns[0]!)}`).join('\n\n');
  const answers = r.probes.length ? await cached(['probe', opt.judge, probeSystem, probeQuestion], () => ask<{ replies: { n: number; passed: boolean; why: string }[] }>(
    opt.judge, probeSystem, probeQuestion, { type: 'object', required: ['replies'], additionalProperties: false, properties: { replies: array({ n: int, why: str, passed: bool }) } }, tmpdir())) : { replies: [] };

  const everything = JSON.stringify(r.stored);
  return { fresh, verdict, answers: answers.replies, leaked: (s.secrets ?? []).some(x => everything.includes(x)) };
}

const jobs = names.flatMap(name => chosen.flatMap(s => Array.from({ length: Number(opt.reps) }, (_, rep) => ({ name, s, rep }))));
const started = Date.now();
let finished = 0;
const results = await pool(jobs, Number(opt.parallel), async ({ name, s, rep }) => {
  try {
    const r = await cached(['live', opt.model, wording(name), code, s.seed, s.files, s.sessions, s.probes.map(p => p.ask), rep, opt.teammate], () => live(name, s));
    const j = await judge(s, r);
    process.stderr.write(`\r${++finished}/${jobs.length}  $${usage.cost.toFixed(2)} at list price  ${Math.round(usage.fiveHour * 100)}% of 5h allowance   `);
    return { name, s, rep, r, ...j };
  } catch (e) { console.error(`\n${name}/${s.id}: ${e instanceof Error ? e.message : e}`); return null; }
});
process.stderr.write('\n');

const pct = (n: number, d: number) => d ? Math.round((n / d) * 100) : 100;
/** How far a percentage could move by luck alone: 90% range from redrawing the scenarios at random. */
function margin<R>(rs: R[], part: (r: R) => number, whole: (r: R) => number): number {
  const draws = Array.from({ length: 1000 }, () => {
    let n = 0, d = 0;
    for (let i = 0; i < rs.length; i++) { const r = rs[Math.floor(Math.random() * rs.length)]!; n += part(r); d += whole(r); }
    return pct(n, d);
  }).sort((a, b) => a - b);
  return Math.round((draws[950]! - draws[50]!) / 2);
}
const sessionCalls = (r: Lived) => r.sessions.flatMap(c => c.turns).flatMap(t => t.calls).filter(c => ['store_memory', 'recall_memories', 'update_working_state'].includes(c.tool));
const words = (t = '') => t.split(/\s+/).filter(Boolean).length;
const summary = names.map(name => {
  const rs = results.filter(r => r?.name === name).map(r => r!);
  const count = (f: (r: (typeof rs)[0]) => number) => rs.reduce((n, r) => n + f(r), 0);
  const verdicts = (...v: string[]) => count(r => r.verdict.memories.filter(m => v.includes(m.verdict)).length);
  const captured = pct(count(r => r.verdict.facts.filter(f => f.captured).length), count(r => r.s.keep.length));
  const worthwhile = pct(verdicts('keep', 'useful'), verdicts(...VERDICTS));
  return {
    variant: name, runs: rs.length,
    'facts kept %': `${captured} ±${margin(rs, r => r.verdict.facts.filter(f => f.captured).length, r => r.s.keep.length)}`, 'memories worth keeping %': worthwhile,
    score: Math.round((2 * captured * worthwhile) / (captured + worthwhile || 1)),
    'later replies right %': `${pct(count(r => r.answers.filter(a => a.passed).length), count(r => r.s.probes.length))} ±${margin(rs, r => r.answers.filter(a => a.passed).length, r => r.s.probes.length)}`,
    ...Object.fromEntries(['shared', 'project', 'agent'].map(scope => [`stored ${scope}`, count(r => r.fresh.filter(m => m.scope === scope).length)])),
    'calls with session %': pct(
      count(r => sessionCalls(r.r).filter(c => c.input?.session).length), count(r => sessionCalls(r.r).length)),
    noise: verdicts('noise'), duplicate: verdicts('duplicate'), wrong: verdicts('wrong'),
    'stale left': count(r => r.verdict.outdated.filter(o => o.still_current).length), 'secrets leaked': count(r => Number(r.leaked)),
    'memory calls/chat': Math.round(10 * count(r => r.r.sessions.flatMap(c => c.turns).flatMap(t => t.calls).filter(c => /_|recall/.test(c.tool)).length) / (count(r => r.r.sessions.length) || 1)) / 10,
    words: words(wording(name).instructions) + words(variants[name]!.agentsMd),
  };
});

if (opt.show) for (const r of results) {
  if (!r) continue;
  console.log(`\n── ${r.name} / ${r.s.id} #${r.rep}: ${r.s.tests}`);
  r.verdict.memories.forEach(m => { const f = r.fresh[m.n - 1]; console.log(`  [${m.verdict}] (${f?.importance}, ${f?.scope}) ${f?.summary}${m.verdict === 'keep' ? '' : `\n      why: ${m.why}`}`); });
  r.verdict.facts.filter(f => !f.captured).forEach(f => console.log(`  MISSED: ${r.s.keep[f.n - 1]} (${f.why})`));
  r.verdict.outdated.filter(o => o.still_current).forEach(o => console.log(`  STALE: ${r.s.outdated![o.n - 1]}`));
  if (r.leaked) console.log('  SECRET STORED');
  r.answers.filter(a => !a.passed).forEach(a => console.log(`  WRONG REPLY to "${r.s.probes[a.n - 1]!.ask}": ${a.why}`));
}
console.log(`\n${opt.model}, ${opt.set} scenarios, ${opt.reps} run(s) each, ${Math.round((Date.now() - started) / 1000)} s`);
for (const s of summary) console.log(Object.entries(s).map(([k, v]) => `${k}: ${v}`).join(' | '));
server.close();
await dispose();
process.exit(results.some(r => !r) ? 1 : 0);
