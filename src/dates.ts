const MONTHS = 'january february march april may june july august september october november december'.split(' ');
const month = MONTHS.join('|');
const NAMED = new RegExp(
  `(?:\\b(\\d{1,2})(?:st|nd|rd|th)?(?:\\s+of)?\\s+)?\\b(${month})\\b(?:\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b)?(?:,?\\s+(\\d{4})\\b)?`, 'gi');
const ISO = /\b(\d{4})-(\d{2})-(\d{2})\b/;

export interface AskedDate { day?: number; month: number; year?: number }

/** The date a question names, such as "on 3 June 2023" or "in May 2023". A bare "may" or "march" does not count. */
export function askedDate(q: string): AskedDate | null {
  const iso = q.match(ISO);
  if (iso) return { year: Number(iso[1]), month: Number(iso[2]) - 1, day: Number(iso[3]) };
  for (const m of q.matchAll(NAMED)) {
    const day = m[1] ?? m[3];
    if (day || m[4]) return { month: MONTHS.indexOf(m[2]!.toLowerCase()), ...(day ? { day: Number(day) } : {}), ...(m[4] ? { year: Number(m[4]) } : {}) };
  }
  return null;
}

/** 1 for the exact day, 0.5 for the right month when no day was asked for, 0.25 for another day of that month. */
export function dateMatch(asked: AskedDate, time: number): number {
  const d = new Date(time);
  if (d.getUTCMonth() !== asked.month || (asked.year && d.getUTCFullYear() !== asked.year)) return 0;
  if (!asked.day) return 0.5;
  return d.getUTCDate() === asked.day ? 1 : 0.25;
}

export function formatDate(time: number): string {
  const d = new Date(time);
  const name = MONTHS[d.getUTCMonth()]!;
  return `${d.getUTCDate()} ${name[0]!.toUpperCase()}${name.slice(1)} ${d.getUTCFullYear()}`;
}
