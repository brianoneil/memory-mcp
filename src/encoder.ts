// A small transformer that runs inside the worker, so a search needs no AI call.
// One pass over a text gives two vectors:
//   gemma  what EmbeddingGemma's query vector should look like, compared with memories' EmbeddingGemma vectors
//   own    this model's own opinion, compared with the vectors it made for memories
// Trained in tools/train-encoder to find the memory that answers a question.
import { Vector } from './embed.js';

export interface Encoded { gemma: Vector; own: Vector }
export type Kind = 'query' | 'memory';

interface Header {
  vocab: string[]; dim: number; layers: number; heads: number; inner: number; out: number; own: number;
  positions: number; queryTokens: number;
}
interface Wasm {
  memory: WebAssembly.Memory;
  alloc(bytes: number): number;
  init(): void;
  dense(x: number, n: number, d: number, w: number, o: number, out: number, scratch: number): void;
  layerNorm(x: number, n: number, d: number, gain: number, bias: number): void;
  dots(query: number, rows: number, n: number, d: number, out: number): void;
  layer(x: number, n: number, d: number, heads: number, inner: number, w: number, scratch: number): void;
}
interface Encoder extends Omit<Header, 'vocab'> {
  ids: Map<string, number>;
  wasm: Wasm;
  rows: Int8Array; rowScale: Float32Array; position: Float32Array; kind: Float32Array;
  norm: number; layer: number[]; outputs: Record<keyof Encoded, number>;
  x: number; scratch: number; pooled: number; result: number;
  question: number; rows8: number; found: number;
}
const ROWS_AT_ONCE = 256;

let encoder: Encoder | undefined;

export function loadEncoder(file: ArrayBuffer, module: WebAssembly.Module): void {
  const wasm = new WebAssembly.Instance(module, { env: { abort() { throw new Error('encoder failed'); } } }).exports as unknown as Wasm;
  const headerLength = new Uint32Array(file, 0, 1)[0]!;
  const { vocab, ...h } = JSON.parse(new TextDecoder().decode(new Uint8Array(file, 4, headerLength))) as Header;
  const { dim, inner } = h;
  let at = 4 + headerLength;
  const floats = (n: number) => { const a = new Float32Array(file, at, n); at += n * 4; return a; };

  // tools/train-encoder/export.py writes every float array first, then the int8 matrices in the same order
  type Dense = { rows: number; cols: number; floats: Float32Array; at: number };
  const matrices: Dense[] = [];
  const dense = (rows: number, cols: number): Dense => {
    const m = { rows, cols, floats: floats(rows * 3), at: 0 }; // each row's scale, sum and bias
    matrices.push(m);
    return m;
  };
  const rowScale = floats(vocab.length);
  const position = floats(h.positions * dim);
  const kind = floats(2 * dim);
  const firstNorm = floats(2 * dim);
  const layers = Array.from({ length: h.layers }, () => {
    const attention = [dense(dim, dim), dense(dim, dim), dense(dim, dim), dense(dim, dim)];
    const norm1 = floats(2 * dim);
    const feed = [dense(inner, dim), dense(dim, inner)];
    return { attention, norm1, feed, norm2: floats(2 * dim) };
  });
  const [gemma, own] = [dense(h.out, dim), dense(h.own, dim)];
  const rows = new Int8Array(file, at, vocab.length * dim);
  at += rows.length;
  for (const m of matrices) { m.at = at; at += m.rows * m.cols; }

  const put = (parts: (Dense | Float32Array)[]): number => {
    const start = wasm.alloc(parts.reduce((n, p) => n + (p instanceof Float32Array ? p.byteLength : p.rows * p.cols + p.floats.byteLength), 0));
    const memory = new Uint8Array(wasm.memory.buffer);
    let to = start;
    const copy = (a: Float32Array | Int8Array) => { memory.set(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), to); to += a.byteLength; };
    for (const p of parts) {
      if (p instanceof Float32Array) copy(p);
      else { copy(new Int8Array(file, p.at, p.rows * p.cols)); copy(p.floats); }
    }
    return start;
  };
  wasm.init();
  const n = h.positions;
  encoder = {
    ...h, wasm, rows, rowScale, position, kind,
    ids: new Map(vocab.map((w, i) => [w, i])),
    norm: put([firstNorm]),
    layer: layers.map(l => put([...l.attention, l.norm1, ...l.feed, l.norm2])),
    outputs: { gemma: put([gemma]), own: put([own]) },
    x: wasm.alloc(n * dim * 4), scratch: wasm.alloc((5 * n * dim + 2 * n * inner + n + 4) * 4),
    pooled: wasm.alloc(dim * 4), result: wasm.alloc(Math.max(h.out, h.own) * 4),
    question: wasm.alloc(h.out * 2), rows8: wasm.alloc(ROWS_AT_ONCE * h.out), found: wasm.alloc(ROWS_AT_ONCE * 4),
  };
}

function ready(): Encoder {
  if (!encoder) throw new Error('Encoder not loaded');
  return encoder;
}

/** BERT uncased word pieces, including the start and end markers. */
export function tokenize(text: string, limit: number): number[] {
  const { ids } = ready();
  const [unknown, start, end] = [ids.get('[UNK]')!, ids.get('[CLS]')!, ids.get('[SEP]')!];
  const words = text
    .replace(/[\u0000\ufffd]|(?![\t\n\r])\p{C}/gu, '')
    .replace(/[\u4e00-\u9fff\u3400-\u4dbf\uf900-\ufaff]/g, ' $& ')
    .normalize('NFD').replace(/\p{Mn}/gu, '')
    .toLowerCase()
    .match(/[\p{P}$+<=>^`|~]|[^\s\p{P}$+<=>^`|~]+/gu) ?? [];
  const out = [start];
  for (const word of words) {
    if (out.length >= limit - 1) break;
    const chars = [...word];
    const pieces: number[] = [];
    let from = 0;
    while (from < chars.length && chars.length <= 100) {
      let to = chars.length;
      let id: number | undefined;
      for (; to > from; to--) {
        id = ids.get((from ? '##' : '') + chars.slice(from, to).join(''));
        if (id !== undefined) break;
      }
      if (id === undefined) { pieces.length = 0; break; }
      pieces.push(id);
      from = to;
    }
    out.push(...(pieces.length ? pieces : [unknown]));
  }
  return [...out.slice(0, limit - 1), end];
}

/** Encoding holds up everything else in the worker. Wait for this first, so requests and replies already started can go out. */
export const pause = () => new Promise<void>(done => setTimeout(done, 0));

/** Null when the text has no letters or digits. */
export function encode(text: string, as: Kind): Encoded | null {
  if (!/[\p{L}\p{N}]/u.test(text)) return null;
  const e = ready();
  const { dim, wasm, rows, rowScale, position, kind } = e;
  const tokens = tokenize(text, as === 'query' ? e.queryTokens : e.positions);
  const n = tokens.length;

  const x = new Float32Array(wasm.memory.buffer, e.x, n * dim);
  const typeAt = as === 'query' ? 0 : dim;
  for (let t = 0; t < n; t++) {
    const scale = rowScale[tokens[t]!]!, from = tokens[t]! * dim, to = t * dim;
    for (let i = 0; i < dim; i++) x[to + i] = rows[from + i]! * scale + position[to + i]!;
  }
  wasm.layerNorm(e.x, n, dim, e.norm, e.norm + dim * 4);
  for (let t = 0; t < n; t++) for (let i = 0; i < dim; i++) x[t * dim + i]! += kind[typeAt + i]!;
  for (const l of e.layer) wasm.layer(e.x, n, dim, e.heads, e.inner, l, e.scratch);

  const pooled = new Float32Array(wasm.memory.buffer, e.pooled, dim).fill(0);
  for (let t = 0; t < n; t++) for (let i = 0; i < dim; i++) pooled[i]! += x[t * dim + i]! / n;
  const head = (w: number, size: number): Vector => {
    wasm.dense(e.pooled, 1, dim, w, size, e.result, e.scratch);
    const v = new Float32Array(wasm.memory.buffer, e.result, size).slice();
    let length = 0;
    for (const y of v) length += y * y;
    length = Math.sqrt(length) || 1;
    for (let i = 0; i < size; i++) v[i]! /= length;
    return v;
  };
  return { gemma: head(e.outputs.gemma, e.out), own: head(e.outputs.own, e.own) };
}

/** int8 vector; `scale` turns a dot product with it into cosine similarity. */
export interface Packed { v: Int8Array; scale: number }

/** Cosine similarity of one vector with many of the same length; 0 where there is none. Thousands take about a millisecond. */
export function cosines(vector: Vector, many: (Packed | null)[]): Float32Array {
  const { wasm, question, rows8, found } = ready();
  const d = vector.length, out = new Float32Array(many.length), { buffer } = wasm.memory;
  let max = 0;
  for (const x of vector) max = Math.max(max, Math.abs(x));
  if (max === 0) return out;
  const unit = 8191 / max;
  const q = new Int16Array(buffer, question, d), rows = new Int8Array(buffer, rows8, ROWS_AT_ONCE * d), dots = new Int32Array(buffer, found, ROWS_AT_ONCE);
  for (let i = 0; i < d; i++) q[i] = Math.round(vector[i]! * unit);
  for (let from = 0; from < many.length; from += ROWS_AT_ONCE) {
    const n = Math.min(ROWS_AT_ONCE, many.length - from);
    for (let i = 0; i < n; i++) { const p = many[from + i]; if (p?.v.length === d) rows.set(p.v, i * d); }
    wasm.dots(question, rows8, n, d, found);
    for (let i = 0; i < n; i++) { const p = many[from + i]; if (p?.v.length === d) out[from + i] = (dots[i]! * p.scale) / unit; }
  }
  return out;
}
