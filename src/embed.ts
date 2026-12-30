import { formatDate } from './dates.js';
import { Encoded, encode, pause } from './encoder.js';
import { Memory } from './types.js';

// Chosen by eval: beat bge-m3, bge-base-en-v1.5 and qwen3-embedding-0.6b on recall.
export const EMBED_MODEL = '@cf/google/embeddinggemma-300m';
// Stored with each vector. Change it whenever indexText() or either model changes, and every memory is re-embedded.
export const VECTORS = 'embeddinggemma-300m+encoder-5';
// Marks vectors made from the fact alone by the in-worker encoder, used until the real ones are ready.
export const PROVISIONAL_MODEL = 'provisional';
const BATCH = 32;
const PARALLEL = 6; // a worker may have six requests in flight
const MAX_CHARS = 6000;

export type Vector = Float32Array; // unit length

async function run(ai: Ai, texts: string[]): Promise<Vector[]> {
  const batches = Array.from({ length: Math.ceil(texts.length / BATCH) }, (_, i) => texts.slice(i * BATCH, (i + 1) * BATCH));
  const out: Vector[][] = [];
  for (let i = 0; i < batches.length; i += PARALLEL) {
    out.push(...await Promise.all(batches.slice(i, i + PARALLEL).map(async batch => {
      const res = (await (ai as any).run(EMBED_MODEL, { text: batch })) as { data?: number[][] };
      if (res.data?.length !== batch.length) throw new Error('Embedding model returned an unexpected response');
      return res.data.map(v => unit(Float32Array.from(v)));
    })));
  }
  return out.flat();
}

function unit(v: Float32Array): Vector {
  const norm = Math.hypot(...v) || 1;
  return v.map(x => x / norm);
}

type Text = Pick<Memory, 'content' | 'summary'>;
type Indexed = Text & Pick<Memory, 'exchange' | 'created_at'>;

/** The fact alone. */
export function memoryText(m: Text): string {
  return m.content.includes(m.summary) ? m.content : `${m.summary}\n${m.content}`;
}

/** What search compares a question with. The encoder was trained on this layout: fact, date, exchange. */
export function indexText(m: Indexed): string {
  return [memoryText(m), formatDate(m.created_at), m.exchange].filter(Boolean).join('\n').slice(0, MAX_CHARS);
}

// The prefixes are EmbeddingGemma's documented retrieval prompts.
export const embedMemories = (ai: Ai, texts: string[]) => run(ai, texts.map(t => `title: none | text: ${t.slice(0, MAX_CHARS)}`));

/** One quick pass over the fact, so a new memory is searchable at once and can be compared with others. */
export const provisional = (m: Text) => encode(memoryText(m).slice(0, MAX_CHARS), 'query');

/** int8 + base64: about 1 KB per memory instead of 15 KB of JSON floats. */
export function encodeVector(v: Vector): string {
  const max = v.reduce((a, x) => Math.max(a, Math.abs(x)), 0) || 1;
  const bytes = new Uint8Array(Int8Array.from(v, x => Math.round((x / max) * 127)).buffer);
  return btoa(String.fromCharCode(...bytes));
}

export function similarity(a: Vector, b: Vector): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i]! * b[i]!;
  return dot;
}

export const insertProvisional = (db: D1Database, memoryId: string, v: Encoded) =>
  db.prepare(`INSERT OR REPLACE INTO memory_embeddings (memory_id, model, vector, own, fact) VALUES (?, ?, ?, ?, ?)`)
    .bind(memoryId, PROVISIONAL_MODEL, encodeVector(v.gemma), encodeVector(v.own), encodeVector(v.own));

/**
 * Give full-quality vectors to memories that lack them: new, edited, merged, restored, or saved during an AI outage.
 * Newest first. Each takes about a tenth of a second of computing, so requests only do a few; the daily job does the rest.
 */
export async function embedMissing(db: D1Database, ai: Ai, limit = 5): Promise<number> {
  const { results } = await db
    .prepare(
      `SELECT m.id, m.content, m.summary, m.exchange, m.created_at, m.updated_at FROM memories m
       LEFT JOIN memory_embeddings e ON e.memory_id = m.id AND e.model = ?
       WHERE e.memory_id IS NULL ORDER BY m.updated_at DESC LIMIT ?`
    )
    .bind(VECTORS, limit)
    .all<Indexed & { id: string; updated_at: number }>();
  if (results.length === 0) return 0;
  const vectors = await embedMemories(ai, results.map(indexText));
  const none = new Float32Array(1);
  const made: { own: Vector; fact: Vector }[] = [];
  for (const m of results) {
    await pause();
    made.push({ own: encode(indexText(m), 'memory')?.own ?? none, fact: provisional(m)?.own ?? none });
  }
  // Skip any memory edited or deleted while we were embedding it
  await db.batch(results.map((m, i) =>
    db.prepare(
      `INSERT OR REPLACE INTO memory_embeddings (memory_id, model, vector, own, fact)
       SELECT id, ?, ?, ?, ? FROM memories WHERE id = ? AND updated_at = ?`
    ).bind(
      VECTORS, encodeVector(vectors[i]!), encodeVector(made[i]!.own), encodeVector(made[i]!.fact), m.id, m.updated_at)
  ));
  return results.length;
}
