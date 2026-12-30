import { News, newsFor, readSession } from './news.js';
import { AskedDate, askedDate, dateMatch } from './dates.js';
import { Encoded, Packed, cosines, encode, pause } from './encoder.js';
import { CachedMemory, COLUMNS, Clause, isOtherSession, toCached, visibleMemories, visibleTo } from './snapshot.js';
import { MemoryClass, Scope, Source, Viewer } from './types.js';

const MS_PER_DAY = 86_400_000;

// Tuned with `npm run eval`; change these only with a before/after run.
const OWN_WEIGHT = 0.4;          // the in-worker encoder's own opinion, next to EmbeddingGemma's
const KEYWORD_WEIGHT = 1;
const KEYWORD_HALF = 30;         // bm25 score that earns half the keyword weight
const NAME_WEIGHT = 0.05;        // the memory is about the person or thing named in the question
const DATE_WEIGHT = 0.2;
const IMPORTANCE_WEIGHT = 0.02;  // per step from 3: a tie-breaker, never enough to beat relevance
const STALE_PER_DAY = 0.005;     // working_state only
const STALE_MAX = 0.1;
const REPEAT_WEIGHT = 0.1;       // pushes down results that mostly repeat a better one
const REPEAT_FLOOR = 0.6;        // similarity where that starts
const REORDERED = 25;            // only the top of the list is worth reordering
export const MIN_SCORE = 0.48;   // the best match must reach this, or nothing is confident
const WEAK_SCORE = 0.3;          // floor for everything else that is returned
const WEAK_LIMIT = 5;
const KEYWORD_CANDIDATES = 400;

export interface RecallParams {
  viewer: Viewer;
  query?: string;
  tags?: string[];
  min_importance?: number;
  memory_class?: MemoryClass;
  cross_agent?: boolean;
  include_history?: boolean;
  limit: number;
}

export interface RecalledMemory {
  id: string;
  agent_id: string;
  summary: string;
  tags: string[];
  importance: number;
  memory_class: MemoryClass;
  scope: Scope;
  scope_id?: string;
  source: Source;
  created_at: number;
  score?: number;
  staleness_days?: number;
  superseded_by?: string;
}

export interface RecallResult {
  results: RecalledMemory[];
  /** Only when there are no confident results: the closest few, which may well be irrelevant. */
  weak_matches?: RecalledMemory[];
  news?: News;
}

const STOPWORDS = new Set(
  ('a an the is are was were be been do does did of in on at to for from with and or not what which who whom whose ' +
   'when where why how i me my we us our you your they them their he she his her it its this that these those can ' +
   'could should would will has have had any there user').split(' ')
);

/** Turn free text into a safe FTS5 query: any word may match, bm25 ranks the rest. */
export function toFtsQuery(q: string): string {
  const words = (q.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(w => w.length > 1);
  const useful = words.filter(w => !STOPWORDS.has(w));
  return [...new Set(useful.length ? useful : words)].slice(0, 40).map(w => `"${w}"`).join(' OR ');
}

export async function recall(db: D1Database, p: RecallParams): Promise<RecallResult> {
  const query = p.query?.trim();
  const reading = visibleMemories(db, p.viewer, p.cross_agent, [readSession(db, p.viewer), ...(query ? [keywordSearch(db, p, query)] : [])]);
  reading.catch(() => {}); // reported when awaited below
  if (query) await pause(); // so the encoding below happens while the database works
  const encoded = query ? encode(query, 'query') : null;
  const { memories, extra } = await reading;
  const found: RecallResult = query
    ? search(memories, p, query, encoded, await withOlder(db, memories, extra[1]!.results)) : { results: browse(memories, p) };
  // With cross_agent, `memories` is everyone's
  const news = p.cross_agent ? undefined
    : newsFor(memories, extra[0]!.results[0], found.results.map(m => m.id)); // not weak matches, which agents are told to ignore
  return { ...found, ...(news ? { news } : {}) };
}

/** Most important first, for listing without a question. */
export function browse(memories: Map<string, CachedMemory>, p: RecallParams): RecalledMemory[] {
  return [...memories.values()]
    .filter(m => matches(m, p))
    .sort((a, b) =>
      Number(a.memory_class === 'working_state') - Number(b.memory_class === 'working_state') ||
      b.importance - a.importance || b.updated_at - a.updated_at)
    .slice(0, p.limit)
    .map(m => present(m));
}

export interface KeywordHit { id: string; bm25: number; memory?: CachedMemory }

/** Keyword hits beyond the in-memory limit still need their details. Only very large accounts have any. */
export async function withOlder(db: D1Database, memories: Map<string, CachedMemory>, hits: KeywordHit[]): Promise<KeywordHit[]> {
  const missing = hits.filter(h => !memories.has(h.id)).slice(0, 50);
  if (missing.length === 0) return hits;
  const { results } = await db.prepare(
    `SELECT ${COLUMNS}, NULL AS vector, NULL AS own, NULL AS fact FROM memories m WHERE id IN (SELECT value FROM json_each(?))`
  ).bind(JSON.stringify(missing.map(h => h.id))).all<Parameters<typeof toCached>[0]>();
  const found = new Map(results.map(r => [r.id, toCached(r)]));
  return hits.map(h => ({ ...h, memory: found.get(h.id) }));
}

const NOT_NAMES = new Set(('What When Where Who Whom Whose Why How Which Did Does Do Is Are Was Were Has Have Had Would Could Can Should Will ' +
  'The A An In On At If And Or Of For To With').split(' '));
const namesIn = (q: string) => [...new Set(q.match(/(?<![\p{L}\p{N}])\p{Lu}\p{L}+/gu) ?? [])].filter(w => !NOT_NAMES.has(w));

/** How well each memory answers the question, before keywords, importance and age. */
function relevance(memories: CachedMemory[], query: string, q: Encoded): Float32Array {
  const names = namesIn(query), asked = askedDate(query);
  const scores = cosines(q.gemma, memories.map(m => m.vector));
  const own = cosines(q.own, memories.map(m => m.own));
  memories.forEach((m, i) => {
    scores[i]! += OWN_WEIGHT * (m.own ? own[i]! : scores[i]!);
    if (names.length) scores[i]! += (NAME_WEIGHT * names.filter(n => m.summary.includes(n)).length) / names.length;
    if (asked) scores[i]! += DATE_WEIGHT * dateMatch(asked, m.created_at);
  });
  return scores;
}

export function search(
  memories: Map<string, CachedMemory>, p: RecallParams, query: string, encoded: Encoded | null, keywordHits: KeywordHit[]
): RecallResult {
  const scored = new Map<string, { m: CachedMemory; score: number }>();
  if (encoded) {
    const candidates = [...memories.values()].filter(m => m.vector && matches(m, p));
    const scores = relevance(candidates, query, encoded);
    candidates.forEach((m, i) => scored.set(m.id, { m, score: scores[i]! }));
  }
  for (const hit of keywordHits) {
    const boost = KEYWORD_WEIGHT * (hit.bm25 / (hit.bm25 + KEYWORD_HALF));
    const known = scored.get(hit.id);
    const m = hit.memory ?? memories.get(hit.id);
    if (known) known.score += boost;
    // Without a vector there is nothing to judge a keyword match against, so let it through
    else if (m) scored.set(hit.id, { m, score: MIN_SCORE + boost });
  }

  // Silently missing something like an allergy is worse than showing a doubtful match, so if
  // nothing is confident, offer the closest few separately and let the caller judge.
  const sorted = [...scored.values()].filter(x => x.score >= WEAK_SCORE).sort((a, b) => b.score - a.score);
  const confident = sorted.length > 0 && sorted[0]!.score >= MIN_SCORE;
  const now = Date.now();
  const ranked = sorted.slice(0, confident ? p.limit + 30 : WEAK_LIMIT)
    .map(({ m, score }) => {
      const staleness = m.memory_class === 'working_state'
        ? Math.min(STALE_MAX, STALE_PER_DAY * ((now - m.updated_at) / MS_PER_DAY)) : 0;
      return { m, score: score + IMPORTANCE_WEIGHT * (m.importance - 3) - staleness };
    })
    .sort((a, b) => b.score - a.score);
  const results = spread(ranked, p.limit).map(({ m, score }) => present(m, score));

  if (confident) return { results };
  return { results: [], ...(results.length ? { weak_matches: results } : {}) };
}

/** Best first, but a memory that mostly repeats one already chosen gives way to a similar-scoring one that adds something. */
function spread<T extends { m: CachedMemory; score: number }>(ranked: T[], limit: number): T[] {
  const left = ranked.slice(0, REORDERED).map(x => ({ x, repeat: 0 }));
  const out: T[] = [];
  while (left.length && out.length < limit) {
    let best = 0;
    for (let i = 1; i < left.length; i++) {
      if (left[i]!.x.score - REPEAT_WEIGHT * left[i]!.repeat > left[best]!.x.score - REPEAT_WEIGHT * left[best]!.repeat) best = i;
    }
    const { x } = left.splice(best, 1)[0]!;
    out.push(x);
    if (!x.m.vector) continue;
    const alike = cosines(unpacked(x.m.vector), left.map(l => l.x.m.vector));
    left.forEach((l, i) => { l.repeat = Math.max(l.repeat, alike[i]! - REPEAT_FLOOR); });
  }
  return [...out, ...ranked.slice(REORDERED)].slice(0, limit);
}
const unpacked = ({ v, scale }: Packed) => Float32Array.from(v, x => x * scale);

export function keywordSearch(db: D1Database, p: RecallParams, query: string): D1PreparedStatement {
  const fts = toFtsQuery(query);
  if (!fts) return db.prepare(`SELECT id, 0 AS bm25 FROM memories WHERE 0`);
  const where = buildFilter(p);
  return db.prepare(
    `SELECT m.id, -bm25(memories_fts) AS bm25
     FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
     WHERE memories_fts MATCH ? AND ${where.sql} ORDER BY bm25 DESC LIMIT ${KEYWORD_CANDIDATES}`
  ).bind(fts, ...where.args);
}

// The same filters twice: in SQL for keyword hits, and here for memories already in RAM
function matches(m: CachedMemory, p: RecallParams): boolean {
  return (p.include_history || !m.superseded_by) &&
    (p.cross_agent || !isOtherSession(m, p.viewer)) &&
    m.importance >= (p.min_importance ?? 1) &&
    (!p.memory_class || m.memory_class === p.memory_class) &&
    (p.tags ?? []).every(t => m.tags.includes(t));
}

function buildFilter(p: RecallParams): Clause {
  const visible = visibleTo(p.viewer, p.cross_agent);
  const sql = [visible.sql];
  const args = [...visible.args];
  if (!p.include_history) sql.push('m.superseded_by IS NULL');
  if (p.min_importance && p.min_importance > 1) { sql.push('m.importance >= ?'); args.push(p.min_importance); }
  if (p.memory_class) { sql.push('m.memory_class = ?'); args.push(p.memory_class); }
  for (const tag of p.tags ?? []) {
    sql.push('EXISTS (SELECT 1 FROM json_each(m.tags) WHERE value = ?)');
    args.push(tag);
  }
  return { sql: sql.join(' AND '), args };
}

function present(r: CachedMemory, score?: number): RecalledMemory {
  return {
    id: r.id,
    agent_id: r.agent_id,
    summary: r.summary,
    tags: r.tags,
    importance: r.importance,
    memory_class: r.memory_class,
    scope: r.scope,
    ...(r.scope_id ? { scope_id: r.scope_id } : {}),
    source: r.source,
    created_at: r.created_at,
    ...(score !== undefined ? { score: Math.round(score * 1000) / 1000 } : {}),
    ...(r.memory_class === 'working_state'
      ? { staleness_days: Math.floor((Date.now() - r.updated_at) / MS_PER_DAY) } : {}),
    ...(r.superseded_by ? { superseded_by: r.superseded_by } : {}),
  };
}

/** Current long-term memories that say something close to this and that it could replace. Compares facts, not where they came from. */
export function findSimilar(
  memories: Map<string, CachedMemory>, fact: Float32Array, replaceable: (m: CachedMemory) => boolean, minSimilarity: number
): { id: string; summary: string; similarity: number }[] {
  const candidates = [...memories.values()].filter(m => m.fact && !m.superseded_by && m.memory_class === 'long_term' && replaceable(m));
  const similarity = cosines(fact, candidates.map(m => m.fact));
  return candidates
    .map((m, i) => ({ id: m.id, summary: m.summary, similarity: Math.round(similarity[i]! * 100) / 100 }))
    .filter(x => x.similarity >= minSimilarity)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, 3);
}
