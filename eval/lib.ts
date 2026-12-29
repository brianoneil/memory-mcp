import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { getPlatformProxy } from 'wrangler';
import { loadEncoder } from '../src/encoder.js';

const CACHE = 'eval/.cache';

export function loadEncoderFile() {
  const b = readFileSync('src/encoder.bin');
  loadEncoder(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer);
}

/** Local throwaway D1 plus the real Workers AI, with AI replies cached on disk so reruns are fast and repeatable. */
export async function setup() {
  loadEncoderFile();
  mkdirSync(`${CACHE}/ai`, { recursive: true });
  const proxy = await getPlatformProxy<{ DB: D1Database; BASELINE_DB: D1Database; AI: Ai }>({ configPath: 'eval/wrangler.toml', persist: false });
  const db = proxy.env.DB;
  const real = proxy.env.AI;
  const ai = {
    async run(model: string, input: unknown) {
      const file = `${CACHE}/ai/${createHash('sha256').update(JSON.stringify([model, input])).digest('hex')}.json`;
      if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
      let out: unknown;
      for (let attempt = 1; ; attempt++) {
        try { out = await (real as any).run(model, input); break; }
        catch (e) { if (attempt === 4) throw e; await new Promise(r => setTimeout(r, 500 * attempt)); }
      }
      writeFileSync(file, JSON.stringify(out));
      return out;
    },
  } as unknown as Ai;
  return { db, baselineDb: proxy.env.BASELINE_DB, ai, dispose: proxy.dispose };
}

/** `upTo` stops early, e.g. '0003' gives the original schema. */
export async function migrate(db: D1Database, upTo = '9999') {
  for (const file of readdirSync('migrations').sort().filter(f => f.slice(0, 4) <= upTo)) {
    const sql = readFileSync(`migrations/${file}`, 'utf8').replace(/--.*$/gm, '');
    // Split only where a new top-level statement starts, keeping trigger bodies whole
    for (const stmt of sql.split(/;\s*(?=CREATE|ALTER|DROP|INSERT INTO memories_fts\(memories_fts\) |INSERT INTO memory_changes \(memory_id, rev\) SELECT id, rowid|$)/)) {
      if (stmt.trim()) await db.prepare(stmt).run();
    }
  }
}

export async function pool<T, R>(items: T[], size: number, fn: (item: T, i: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < items.length) { const i = next++; out[i] = await fn(items[i]!, i); }
  }));
  return out;
}

export interface Locomo { id: string; facts: { id: string; text: string; evidence: string[] }[]; questions: { q: string; evidence: string[] }[] }

/** LoCoMo (Maharana et al. 2024, CC BY-NC 4.0). Downloaded on first use, never committed. */
export async function locomo(): Promise<Locomo[]> {
  const file = `${CACHE}/locomo10.json`;
  if (!existsSync(file)) {
    mkdirSync(CACHE, { recursive: true });
    const r = await fetch('https://raw.githubusercontent.com/snap-research/locomo/main/data/locomo10.json');
    if (!r.ok) throw new Error(`LoCoMo download failed: ${r.status}`);
    writeFileSync(file, await r.text());
  }
  const raw = JSON.parse(readFileSync(file, 'utf8')) as any[];
  return raw.map((conv, ci) => {
    const facts = Object.values(conv.observation as Record<string, Record<string, [string, string | string[]][]>>)
      .flatMap(session => Object.values(session).flat())
      .map(([text, ev], i) => ({ id: `L${ci}-${i}`, text, evidence: [ev].flat().map(String) }));
    const covered = new Set(facts.flatMap(f => f.evidence));
    // Category 5 is adversarial (premise is false). Skip questions whose evidence never became a fact.
    const questions = (conv.qa as any[])
      .filter(q => q.category !== 5 && q.evidence?.some((e: string) => covered.has(e)))
      .map(q => ({ q: String(q.question), evidence: q.evidence as string[] }));
    return { id: conv.sample_id as string, facts, questions };
  });
}
