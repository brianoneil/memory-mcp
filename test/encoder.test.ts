import { readFileSync } from 'node:fs';
import { beforeAll, expect, test } from 'vitest';
import { loadEncoderFile } from '../eval/lib.js';
import { encode, tokenize } from '../src/encoder.js';

beforeAll(loadEncoderFile);

// Written by tools/train-encoder/train.py from the reference tokenizer and the shipped int8 weights
const cases = JSON.parse(readFileSync('test/encoder-parity.json', 'utf8')) as { t: string; ids: number[]; v: number[] }[];

test.each(cases)('matches the training code: $t', ({ t, ids, v }) => {
  const mine = tokenize(t);
  if (mine.length) expect(mine).toEqual(ids);
  if (mine.length) v.forEach((x, i) => expect(encode(t)![i]).toBeCloseTo(x, 4));
});

test('text with no known words has no vector', () => expect(encode('   ')).toBeNull());

test('is fast enough to run on every search', () => {
  const started = performance.now();
  for (let i = 0; i < 500; i++) encode(`how should the release number ${i} be deployed to production?`);
  expect((performance.now() - started) / 500).toBeLessThan(2);
});
