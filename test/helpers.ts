import { getPlatformProxy } from 'wrangler';
import { migrate } from '../eval/lib.js';

export async function openDb() {
  const proxy = await getPlatformProxy<{ DB: D1Database }>({ configPath: 'test/wrangler.toml', persist: false });
  await migrate(proxy.env.DB);
  return { db: proxy.env.DB, dispose: proxy.dispose };
}

export async function clear(db: D1Database) {
  await db.batch(
    ['memories', 'memories_archive', 'memory_embeddings', 'consolidation_proposals', 'consolidation_runs', 'events', 'agent_keys']
      .map(t => db.prepare(`DELETE FROM ${t}`))
  );
}

/** Deterministic stand-in: texts sharing words get similar vectors. Real model quality is measured by `npm run eval`. */
function embed(text: string): number[] {
  const v = new Array<number>(256).fill(0);
  for (const word of text.replace(/^.*?(text|query): /s, '').toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    let h = 7;
    for (const ch of word) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    v[h % 256]! += 1;
  }
  return v;
}

export function fakeAi(review: (prompt: string) => unknown = () => ({ merges: [], conflicts: [] })): Ai {
  return {
    run: async (_model: string, input: any) =>
      input.text ? { data: input.text.map(embed) } : { response: review(input.messages[0].content) },
  } as unknown as Ai;
}

export const brokenAi = { run: async () => { throw new Error('AI is down'); } } as unknown as Ai;
