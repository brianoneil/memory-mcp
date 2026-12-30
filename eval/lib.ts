import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { getPlatformProxy } from 'wrangler';
import { loadEncoder } from '../src/encoder.js';

const CACHE = 'eval/.cache';

export function loadEncoderFile() {
  const b = readFileSync('src/encoder.bin');
  loadEncoder(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer, new WebAssembly.Module(readFileSync('src/transformer.wasm')));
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

/** `upTo` stops early, e.g. '0003' gives the original schema. `from` continues from there. */
export async function migrate(db: D1Database, upTo = '9999', from = '0000') {
  for (const file of readdirSync('migrations').sort().filter(f => f.slice(0, 4) >= from && f.slice(0, 4) <= upTo)) {
    const sql = readFileSync(`migrations/${file}`, 'utf8').replace(/--.*$/gm, '');
    // Split only where a new top-level statement starts, keeping trigger bodies whole
    for (const stmt of sql.split(/;\s*(?=CREATE|ALTER|DROP|UPDATE \w+ SET group_id = 'default'|INSERT INTO (?:share_groups|group_members|projects) |INSERT INTO memories_fts\(memories_fts\) |INSERT INTO memory_changes \(memory_id, rev\) SELECT id, rowid|$)/)) {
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

export interface Locomo { id: string; facts: { id: string; text: string; exchange: string; at: number; evidence: string[] }[]; questions: { q: string; evidence: string[] }[] }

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
    // What was said, and when: the message each fact came from and the one before it, as an agent would save them
    const turns = new Map<string, { said: string; before: string; at: number }>();
    for (const [session, said] of Object.entries(conv.conversation as Record<string, any>)) {
      if (!Array.isArray(said)) continue;
      const at = Date.parse(conv.conversation[`${session}_date_time`].replace(/^.* on (\d+) (\w+), (\d+)$/, '$1 $2 $3 UTC'));
      const lines = said.map(t => `${t.speaker}: ${t.text}${t.blip_caption ? ` [shares ${t.blip_caption}]` : ''}`);
      said.forEach((t, i) => turns.set(t.dia_id, { said: lines[i]!, before: lines[i - 1] ?? '', at }));
    }
    const facts = Object.values(conv.observation as Record<string, Record<string, [string, string | string[]][]>>)
      .flatMap(session => Object.values(session).flat())
      .map(([text, ev], i) => {
        const evidence = [ev].flat().map(String);
        const from = evidence.flatMap(e => turns.get(e) ?? []);
        const exchange = [from[0]?.before, ...from.map(t => t.said)].filter(Boolean).join('\n');
        return { id: `L${ci}-${i}`, text, exchange, at: from[0]?.at ?? 0, evidence };
      });
    const covered = new Set(facts.flatMap(f => f.evidence));
    // Category 5 is adversarial (premise is false). Skip questions whose evidence never became a fact.
    const questions = (conv.qa as any[])
      .filter(q => q.category !== 5 && q.evidence?.some((e: string) => covered.has(e)))
      .map(q => ({ q: String(q.question), evidence: q.evidence as string[] }));
    return { id: conv.sample_id as string, facts, questions };
  });
}
