// Turns a question into an EmbeddingGemma-compatible vector inside the worker, in well under a millisecond.
// It is a lookup table of word-piece vectors plus one matrix, trained (tools/train-encoder) to imitate the
// real model on 100k public questions. Stored memories still use the real model.
import { Vector } from './embed.js';

interface Encoder {
  vocab: Map<string, number>;
  dim: number;
  out: number;
  rowScale: Float32Array;
  rows: Int8Array;
  projection: Float32Array; // out x dim
  bias: Float32Array;
}

let encoder: Encoder | undefined;

export function loadEncoder(file: ArrayBuffer): void {
  const headerLength = new Uint32Array(file, 0, 1)[0]!;
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(file, 4, headerLength))) as { vocab: string[]; dim: number; out: number };
  const { vocab, dim, out } = header;
  let at = 4 + headerLength;
  const floats = (n: number) => { const a = new Float32Array(file, at, n); at += n * 4; return a; };
  const bytes = (n: number) => { const a = new Int8Array(file, at, n); at += n; return a; };
  const rowScale = floats(vocab.length);
  const projectionScale = floats(out);
  const bias = floats(out);
  const rows = bytes(vocab.length * dim);
  const packed = bytes(out * dim);
  const projection = new Float32Array(out * dim);
  for (let i = 0; i < packed.length; i++) projection[i] = packed[i]! * projectionScale[(i / dim) | 0]!;
  encoder = { vocab: new Map(vocab.map((w, i) => [w, i])), dim, out, rowScale, rows, projection, bias };
}

const MAX_TOKENS = 512;

/** BERT uncased word pieces, matching the tokenizer the table was trained with. */
export function tokenize(text: string, vocab = encoder!.vocab): number[] {
  const words = text
    .replace(/[\u0000\ufffd]|(?![\t\n\r])\p{C}/gu, '')
    .replace(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g, ' $& ')
    .normalize('NFD').replace(/\p{Mn}/gu, '')
    .toLowerCase()
    .match(/[\p{P}$+<=>^`|~]|[^\s\p{P}$+<=>^`|~]+/gu) ?? [];
  const ids: number[] = [];
  for (const word of words) {
    const chars = [...word];
    if (chars.length > 100) continue;
    const pieces: number[] = [];
    let start = 0;
    while (start < chars.length) {
      let end = chars.length;
      let id: number | undefined;
      for (; end > start; end--) {
        id = vocab.get((start ? '##' : '') + chars.slice(start, end).join(''));
        if (id !== undefined) break;
      }
      if (id === undefined) { pieces.length = 0; break; } // unknown word: ignored, as in training
      pieces.push(id);
      start = end;
    }
    ids.push(...pieces);
    if (ids.length >= MAX_TOKENS) break;
  }
  return ids.slice(0, MAX_TOKENS);
}

/** Null when the text has no known words. */
export function encode(text: string): Vector | null {
  if (!encoder) throw new Error('Encoder not loaded');
  const { dim, out, rowScale, rows, projection, bias } = encoder;
  const ids = tokenize(text);
  if (ids.length === 0) return null;

  const sum = new Float32Array(dim);
  for (const id of ids) {
    const scale = rowScale[id]!, offset = id * dim;
    for (let i = 0; i < dim; i++) sum[i]! += rows[offset + i]! * scale;
  }
  let norm = 0;
  for (let i = 0; i < dim; i++) norm += sum[i]! * sum[i]!;
  norm = Math.sqrt(norm) || 1;

  const v = new Float32Array(out);
  let length = 0;
  for (let r = 0; r < out; r++) {
    let x = bias[r]!;
    const offset = r * dim;
    for (let i = 0; i < dim; i++) x += (projection[offset + i]! * sum[i]!) / norm;
    v[r] = x;
    length += x * x;
  }
  length = Math.sqrt(length) || 1;
  for (let r = 0; r < out; r++) v[r]! /= length;
  return v;
}
