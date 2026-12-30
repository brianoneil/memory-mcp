import { expect, test } from 'vitest';
import { askedDate, dateMatch, formatDate } from '../src/dates.js';

test.each([
  ['What did Ann start on 3 June, 2023?', { day: 3, month: 5, year: 2023 }],
  ['what happened on June 3rd 2023', { day: 3, month: 5, year: 2023 }],
  ['any news from May 2023?', { month: 4, year: 2023 }],
  ['the meeting on the 9th of October', { day: 9, month: 9 }],
  ['logs from 2024-02-29', { day: 29, month: 1, year: 2024 }],
  ['may I ask about the march to the sea?', null],
  ['what theme do they like', null],
])('%s', (q, want) => expect(askedDate(q)).toEqual(want));

test('scores exact days above the right month, and other months nothing', () => {
  const at = Date.UTC(2023, 5, 3, 15);
  expect(dateMatch({ day: 3, month: 5, year: 2023 }, at)).toBe(1);
  expect(dateMatch({ month: 5, year: 2023 }, at)).toBe(0.5);
  expect(dateMatch({ day: 9, month: 5 }, at)).toBe(0.25);
  expect(dateMatch({ day: 3, month: 5, year: 2022 }, at)).toBe(0);
  expect(formatDate(at)).toBe('3 June 2023');
});
