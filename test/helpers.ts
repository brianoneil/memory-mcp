import { getPlatformProxy } from 'wrangler';
import { loadEncoderFile, migrate } from '../eval/lib.js';
import { Relation } from '../src/consolidate.js';
import { encode } from '../src/encoder.js';

export async function openDb() {
  const proxy = await getPlatformProxy<{ DB: D1Database }>({ configPath: 'test/wrangler.toml', persist: false });
  loadEncoderFile();
  await migrate(proxy.env.DB);
  return { db: proxy.env.DB, dispose: proxy.dispose };
}

export async function clear(db: D1Database) {
  await db.batch(
    ['memories', 'memories_archive', 'memory_embeddings', 'consolidation_proposals', 'consolidation_runs', 'events', 'agent_keys', 'oauth_tokens', 'oauth_codes', 'oauth_clients']
      .map(t => db.prepare(`DELETE FROM ${t}`))
  );
}

/**
 * Offline stand-in. Embeddings come from the in-worker encoder, so meaning still works; judgements and
 * merge text are whatever the test says. Real model quality is measured by `npm run eval`.
 */
export function fakeAi(
  relation: (older: string, newer: string) => Relation = () => 'related',
  merge: unknown = { content: 'merged fact', summary: 'merged' }
): Ai {
  return {
    run: async (_model: string, input: any) => {
      if (input.text) return { data: input.text.map((t: string) => [...(encode(t.replace(/^title: none \| text: /, ''), 'query')?.gemma ?? new Float32Array(768))]) };
      if (input.questions) {
        const choice = relation(input.state.older, input.state.newer);
        return { answers: { relation: { choice, probabilities: { [choice]: 0.9 } } } };
      }
      return { response: merge };
    },
  } as unknown as Ai;
}

export const brokenAi = { run: async () => { throw new Error('AI is down'); } } as unknown as Ai;
