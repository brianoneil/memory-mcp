import { encode } from './encoder.js';
import { Memory } from './types.js';

// Chosen by eval: beat bge-m3, bge-base-en-v1.5 and qwen3-embedding-0.6b on recall.
export const EMBED_MODEL = '@cf/google/embeddinggemma-300m';
// Marks vectors made by the in-worker encoder, used until the real model has run.
export const PROVISIONAL_MODEL = 'provisional';
const BATCH = 32;
const MAX_CHARS = 6000;

export type Vector = Float32Array; // unit length

async function run(ai: Ai, texts: string[]): Promise<Vector[]> {
  const out: Vector[] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH);
    const res = (await (ai as any).run(EMBED_MODEL, { text: batch })) as { data?: number[][] };
    if (res.data?.length !== batch.length) throw new Error('Embedding model returned an unexpected response');
    out.push(...res.data.map(v => unit(Float32Array.from(v))));
  }
  return out;
}

function unit(v: Float32Array): Vector {
  const norm = Math.hypot(...v) || 1;
  return v.map(x => x / norm);
}

export function memoryText(m: Pick<Memory, 'content' | 'summary'>): string {
  return m.content.includes(m.summary) ? m.content : `${m.summary}\n${m.content}`;
}

// The prefixes are EmbeddingGemma's documented retrieval prompts.
export const embedMemories = (ai: Ai, texts: string[]) =>
  run(ai, texts.map(t => `title: none | text: ${t.slice(0, MAX_CHARS)}`));

/** An instant approximation in the same vector space, so a new memory is searchable before the AI has seen it. */
export const provisionalVector = (m: Pick<Memory, 'content' | 'summary'>) => encode(memoryText(m).slice(0, MAX_CHARS));

/** int8 + base64: about 1 KB per memory instead of 15 KB of JSON floats. */
export function encodeVector(v: Vector): string {
  const max = v.reduce((a, x) => Math.max(a, Math.abs(x)), 0) || 1;
  const bytes = new Uint8Array(Int8Array.from(v, x => Math.round((x / max) * 127)).buffer);
  return btoa(String.fromCharCode(...bytes));
}

export function decodeVector(s: string): Vector {
  const bin = atob(s);
  const v = new Float32Array(bin.length);
  for (let i = 0; i < bin.length; i++) v[i] = (bin.charCodeAt(i) << 24) >> 24;
  return unit(v);
}

export function similarity(a: Vector, b: Vector): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i]! * b[i]!;
  return dot;
}

export const insertProvisional = (db: D1Database, memoryId: string, v: Vector) =>
  db.prepare(`INSERT OR REPLACE INTO memory_embeddings (memory_id, model, vector) VALUES (?, ?, ?)`)
    .bind(memoryId, PROVISIONAL_MODEL, encodeVector(v));

/** Give full-quality vectors to memories that lack one: new, edited, merged, restored, or saved during an AI outage. */
export async function embedMissing(db: D1Database, ai: Ai, limit = 200): Promise<number> {
  const { results } = await db
    .prepare(
      `SELECT m.id, m.content, m.summary, m.updated_at FROM memories m
       LEFT JOIN memory_embeddings e ON e.memory_id = m.id AND e.model = ?
       WHERE e.memory_id IS NULL ORDER BY m.updated_at DESC LIMIT ?`
    )
    .bind(EMBED_MODEL, limit)
    .all<{ id: string; content: string; summary: string; updated_at: number }>();
  if (results.length === 0) return 0;
  const vectors = await embedMemories(ai, results.map(memoryText));
  // Skip any memory edited or deleted while we were embedding it
  await db.batch(results.map((m, i) =>
    db.prepare(
      `INSERT OR REPLACE INTO memory_embeddings (memory_id, model, vector)
       SELECT id, ?, ? FROM memories WHERE id = ? AND updated_at = ?`
    ).bind(EMBED_MODEL, encodeVector(vectors[i]!), m.id, m.updated_at)
  ));
  return results.length;
}
