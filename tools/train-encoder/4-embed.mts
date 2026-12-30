// Embeds the questions and each finished world with the real EmbeddingGemma. Resumable: rerun to continue.
// Uses your Workers AI account: about $1 for everything.
//   npx tsx tools/train-encoder/4-embed.mts <dir>
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { getPlatformProxy } from 'wrangler';
import { memories, questions } from '../../eval/dataset.ts';
import { locomo, pool } from '../../eval/lib.ts';
import { EMBED_MODEL, indexText } from '../../src/embed.ts';
import { Item, Turn, nameless, searchWords } from './facts.ts';

const DAY = 86_400_000;
const dir = process.argv[2];
if (!dir) throw new Error('usage: 4-embed.mts <dir>');
mkdirSync(`${dir}/x`, { recursive: true });
interface World { docs: string[]; facts: string[]; qs: { q: string; pos: number[] }[] }
const { env, dispose } = await getPlatformProxy<{ AI: Ai }>({ configPath: 'eval/wrangler.toml', persist: false });

// EmbeddingGemma's documented retrieval prompts
const asDocument = (t: string) => `title: none | text: ${t}`;
const asQuery = (t: string) => `task: search result | query: ${t}`;

async function embed(texts: string[], parallel: number): Promise<Float32Array> {
  const out = new Float32Array(texts.length * 768);
  const starts = Array.from({ length: Math.ceil(texts.length / 64) }, (_, i) => i * 64);
  await pool(starts, parallel, async at => {
    for (let attempt = 1; ; attempt++) {
      try {
        const batch = texts.slice(at, at + 64);
        const r = (await (env.AI as any).run(EMBED_MODEL, { text: batch })) as { data: number[][] };
        if (r.data?.length !== batch.length) throw new Error('unexpected response');
        r.data.forEach((v, j) => { const n = Math.hypot(...v); out.set(v.map(x => x / n), (at + j) * 768); });
        return;
      } catch (e) {
        if (attempt === 6) throw e;
        await new Promise(done => setTimeout(done, 1500 * attempt));
      }
    }
  });
  return out;
}
const write = (file: string, v: Float32Array) => writeFileSync(file, Buffer.from(v.buffer));

if (!existsSync(`${dir}/questions.f32`)) {
  write(`${dir}/questions.f32`, await embed((JSON.parse(readFileSync(`${dir}/questions.json`, 'utf8')) as string[]).map(asQuery), 16));
}

async function save(name: string, w: World) {
  if (existsSync(`${dir}/x/${name}.f32`)) return;
  const v = await embed([...w.docs.map(asDocument), ...w.qs.map(q => asQuery(q.q))], 4);
  writeFileSync(`${dir}/x/${name}.json`, JSON.stringify(w));
  write(`${dir}/x/${name}.f32`, v);
}
const memory = (fact: string, exchange: string, created_at: number) => indexText({ content: fact, summary: fact, exchange, created_at });

// For watching progress, never for training. LoCoMo conversations 5-9 must not even be watched.
for (const [i, c] of (await locomo()).slice(0, 5).entries()) {
  await save(`dev-locomo${i}`, {
    docs: c.facts.map(f => memory(f.text, f.exchange, f.at)), facts: c.facts.map(f => f.text),
    qs: c.questions.map(q => ({ q: q.q, pos: c.facts.flatMap((f, j) => (f.evidence.some(e => q.evidence.includes(e)) ? [j] : [])) })),
  });
}
const current = memories.filter(m => !memories.some(x => x.replaces === m.id));
await save('dev-hand', {
  docs: current.map(m => m.text), facts: current.map(m => m.text),
  qs: questions.filter(q => q.want.length).map(q => ({ q: q.q, pos: q.want.map(id => current.findIndex(m => m.id === id)).filter(i => i >= 0) })),
});

// Some people ask "what did X do in May 2023?"
const day = (t: number) => new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
const withDate = (q: string, t: number) =>
  q.replace(/\?$/, ` ${new Date(t).getUTCDate() % 2 ? `on ${day(t)}` : `in ${day(t).split(' ').slice(1).join(' ')}`}?`);

// The generated questions always name the person. Agents often do not, and some search with bare words.
function vary(q: string, n: number, d: number, at: number, names: string[]): string {
  if (n === 2 && d % 3 === 0) return withDate(q, at);
  if (n === 1 && d % 3 === 1) return nameless(q, names, q.length % 2 === 0);
  if (n === 0 && d % 3 === 2) return searchWords(d % 2 ? q : nameless(q, names, false).replace(/\bthe user('s)?\b/i, 'user'));
  return q;
}

const worlds = JSON.parse(readFileSync(`${dir}/worlds.json`, 'utf8')) as { a: string; b: string; d: Turn[][] }[];
const byWorld = new Map<number, { d: number; items: Item[] }[]>();
for (const line of readFileSync(`${dir}/facts.jsonl`, 'utf8').split('\n').filter(Boolean)) {
  const x = JSON.parse(line) as { w: number; d: number; items: Item[] };
  byWorld.set(x.w, [...(byWorld.get(x.w) ?? []), x]);
}
const ready = [...byWorld].filter(([w, dialogues]) => dialogues.length >= 27 && !existsSync(`${dir}/x/train${w}.f32`));
await pool(ready, 4, async ([w, dialogues]) => {
  const out: World = { docs: [], facts: [], qs: [] };
  const start = Date.UTC(2021 + (w % 6), w % 12, 1 + (w % 28)), gap = (4 + (w % 9)) * DAY;
  for (const { d, items } of dialogues) {
    const turns = worlds[w]!.d[d]!, at = start + d * gap, first = out.docs.length;
    const say = (i: number) => (turns[i] ? `${turns[i]!.s}: ${turns[i]!.t}` : '');
    for (const { fact, turn } of items) {
      out.docs.push(memory(fact, [say(turn - 1), say(turn)].filter(Boolean).join('\n'), at));
      out.facts.push(fact);
    }
    for (const { turn, qs } of items) {
      const pos = items.flatMap((x, j) => (x.turn === turn ? [first + j] : []));
      qs.forEach((q, n) => out.qs.push({ q: vary(q, n, d, at, [worlds[w]!.a, worlds[w]!.b]), pos }));
    }
  }
  await save(`train${w}`, out);
});
console.log('worlds embedded in this run:', ready.length);
await dispose();
