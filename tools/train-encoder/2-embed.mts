// Embeds the training questions with the real model, plus the tuning sets used to pick a checkpoint.
// Uses your Workers AI account: 100,000 questions cost a few cents.
//   npx tsx tools/train-encoder/2-embed.mts <dir> [how many questions]
import { readFileSync, writeFileSync } from 'node:fs';
import { getPlatformProxy } from 'wrangler';
import { memories, questions } from '../../eval/dataset.ts';
import { locomo, pool } from '../../eval/lib.ts';
import { EMBED_MODEL, embedMemories } from '../../src/embed.ts';

const [dir, count = '100000'] = process.argv.slice(2);
if (!dir) throw new Error('usage: 2-embed.mts <dir> [count]');
const { env, dispose } = await getPlatformProxy<{ AI: Ai }>({ configPath: 'eval/wrangler.toml', persist: false });
const BATCH = 100;

async function embedQueries(texts: string[]): Promise<number[][]> {
  for (let attempt = 1; ; attempt++) {
    try {
      const r = (await (env.AI as any).run(EMBED_MODEL, { text: texts.map(t => `task: search result | query: ${t}`) })) as { data: number[][] };
      if (r.data?.length !== texts.length) throw new Error('unexpected response');
      return r.data;
    } catch (e) {
      if (attempt === 5) throw e;
      await new Promise(done => setTimeout(done, 1000 * attempt));
    }
  }
}

const all = (JSON.parse(readFileSync(`${dir}/q.json`, 'utf8')) as string[]).slice(0, Number(count));
const out = new Float32Array(all.length * 768);
const batches = Array.from({ length: Math.ceil(all.length / BATCH) }, (_, i) => i * BATCH);
await pool(batches, 16, async at => {
  (await embedQueries(all.slice(at, at + BATCH))).forEach((v, j) => out.set(v, (at + j) * 768));
});
writeFileSync(`${dir}/v.f32`, Buffer.from(out.buffer));

// Only the tuning data: the held-out LoCoMo conversations (2-9) must never influence training
const current = memories.filter(m => !memories.some(x => x.replaces === m.id));
const sets = [
  { lab: 'hand', docs: current.map(m => m.text), qs: questions.map(q => ({ q: q.q, want: q.want.map(id => current.findIndex(m => m.id === id)) })) },
  ...(await locomo()).slice(0, 2).map(c => ({
    lab: 'locomo',
    docs: c.facts.map(f => f.text),
    qs: c.questions.map(q => ({ q: q.q, want: c.facts.flatMap((f, i) => (f.evidence.some(e => q.evidence.includes(e)) ? [i] : [])) })),
  })),
];
const dev = [];
for (const s of sets) {
  const qv: number[][] = [];
  for (let i = 0; i < s.qs.length; i += BATCH) qv.push(...(await embedQueries(s.qs.slice(i, i + BATCH).map(q => q.q))));
  dev.push({ ...s, dv: (await embedMemories(env.AI, s.docs)).map(v => [...v]), qv });
}
writeFileSync(`${dir}/dev.json`, JSON.stringify(dev));
await dispose();
