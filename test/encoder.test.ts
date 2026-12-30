import { readFileSync } from 'node:fs';
import { beforeAll, expect, test } from 'vitest';
import { loadEncoderFile } from '../eval/lib.js';
import { similarity } from '../src/embed.js';
import { Kind, cosines, encode, tokenize } from '../src/encoder.js';

beforeAll(loadEncoderFile);

// Written by tools/train-encoder/export.py: the training library's own output for the shipped weights
const cases = JSON.parse(readFileSync('test/encoder-parity.json', 'utf8')) as { text: string; kind: Kind; ids: number[]; gemma: number[]; own: number[] }[];

test.each(cases)('matches the training code: $kind $text', ({ text, kind, ids, gemma, own }) => {
  expect(tokenize(text, kind === 'query' ? 64 : 112)).toEqual(ids);
  const v = encode(text, kind)!;
  // Not digit for digit: the worker works in 7-bit steps, and a value on the edge of one can round either way
  expect(similarity(v.gemma, Float32Array.from(gemma))).toBeGreaterThan(0.995);
  expect(similarity(v.own, Float32Array.from(own))).toBeGreaterThan(0.995);
});

test('text with no words has no vector', () => expect(encode('  \n ', 'query')).toBeNull());

test('comparing one vector with many gives cosine similarity', () => {
  const v = (n: number) => Float32Array.from({ length: 256 }, (_, i) => Math.sin(i * (n + 1)));
  const pack = (x: Float32Array) => { const i8 = Int8Array.from(x, y => Math.round(y * 127)); return { v: i8, scale: 1 / Math.hypot(...i8) }; };
  const question = v(0), length = Math.hypot(...question);
  const unit = question.map(x => x / length);
  const many = Array.from({ length: 600 }, (_, n) => (n % 7 === 3 ? null : pack(v(n))));
  const got = cosines(unit, many);
  many.forEach((p, n) => expect(got[n]).toBeCloseTo(p ? similarity(unit, v(n)) / Math.hypot(...v(n)) : 0, 2));
  expect(cosines(new Float32Array(256), many).every(x => x === 0)).toBe(true);
});

test('is fast enough to run on every search', () => {
  for (let i = 0; i < 20; i++) encode('warm up', 'query');
  const started = performance.now();
  for (let i = 0; i < 50; i++) encode(`how should release number ${i} be deployed to production?`, 'query');
  expect((performance.now() - started) / 50).toBeLessThan(40);
});
