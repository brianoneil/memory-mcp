// Asks a cheap model for memories and questions about each dialogue. Resumable: rerun to continue.
// Uses your Workers AI account: 12,000 dialogues cost about $1.50.
//   npx tsx tools/train-encoder/3-facts.mts <dir> [worlds] [model] [first world]
// The last two let a second model work on later worlds at the same time; @cf/openai/gpt-oss-120b also writes good questions.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { getPlatformProxy } from 'wrangler';
import { pool } from '../../eval/lib.ts';
import { parse, request, Turn } from './facts.ts';

const [dir, count = '400', model = '@cf/google/gemma-4-26b-a4b-it', from = '0'] = process.argv.slice(2);
if (!dir) throw new Error('usage: 3-facts.mts <dir> [worlds] [model] [first world]');
const FIRST_DIRECT = 192; // 5-train.py reports the two kinds of question separately
const file = `${dir}/facts.jsonl`;
const worlds = (JSON.parse(readFileSync(`${dir}/worlds.json`, 'utf8')) as { a: string; b: string; d: Turn[][] }[]).slice(0, Number(count));
const done = new Set(existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => { const x = JSON.parse(l); return `${x.w}-${x.d}`; }) : []);
const todo = worlds.flatMap((w, wi) => w.d.map((turns, di) => ({ w: wi, d: di, turns }))).filter(x => x.w >= Number(from) && !done.has(`${x.w}-${x.d}`));
const { env, dispose } = await getPlatformProxy<{ AI: Ai }>({ configPath: 'eval/wrangler.toml', persist: false });
let failed = 0, finished = 0;
const started = Date.now();
await pool(todo, 16, async ({ w, d, turns }) => {
  for (let attempt = 1; ; attempt++) {
    try {
      const r = (await (env.AI as any).run(model, { ...request(turns, w >= FIRST_DIRECT), max_tokens: 2500, reasoning_effort: 'low' })) as any;
      const items = parse(String(r.response ?? r.choices?.[0]?.message?.content ?? ''), turns);
      if (items.length < 2) throw new Error('unusable reply');
      appendFileSync(file, JSON.stringify({ w, d, items }) + '\n');
      break;
    } catch (e) {
      if (attempt === 4) { failed++; if (failed < 5) console.log(String(e).slice(0, 200)); break; }
      await new Promise(done => setTimeout(done, 2000 * attempt));
    }
  }
  if (++finished % 500 === 0) console.log(finished, '/', todo.length, 'failed', failed, Math.round((Date.now() - started) / 1000) + 's');
});
console.log('done', finished, 'failed', failed);
await dispose();
