import { similarity } from './embed.js';
import { encode } from './encoder.js';
import { CachedMemory, COLUMNS, Clause, cosine, toCached, visibleMemories, visibleTo } from './snapshot.js';
import { MemoryClass, Scope, Source, Viewer } from './types.js';

const MS_PER_DAY = 86_400_000;

// Tuned with `npm run eval`; change these only with a before/after run.
const KEYWORD_WEIGHT = 0.2;
const KEYWORD_HALF = 8;          // bm25 score that earns half the keyword weight
const IMPORTANCE_WEIGHT = 0.02;  // per step from 3: a tie-breaker, never enough to beat relevance
const STALE_PER_DAY = 0.005;     // working_state only
const STALE_MAX = 0.1;
export const MIN_SCORE = 0.25;   // below this, a match is not confident
const WEAK_SCORE = 0.15;         // floor for the "closest we have" fallback
const WEAK_LIMIT = 3;
const KEYWORD_CANDIDATES = 50;
const SIMILAR_SHORTLIST = 20;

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
  const fts = query ? toFtsQuery(query) : '';
  const { memories, extra } = await visibleMemories(db, p.viewer, p.cross_agent, fts ? [keywordSearch(db, p, fts)] : []);
  return query ? search(memories, p, query, extra[0]?.results ?? []) : { results: browse(memories, p) };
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

type KeywordHit = Parameters<typeof toCached>[0] & { bm25: number };

export function search(
  memories: Map<string, CachedMemory>, p: RecallParams, query: string, keywordHits: KeywordHit[]
): RecallResult {
  const scored = new Map<string, { m: CachedMemory; score: number }>();
  const queryVector = encode(query);
  if (queryVector) {
    for (const m of memories.values()) {
      if (m.vector && matches(m, p)) scored.set(m.id, { m, score: cosine(queryVector, m) });
    }
  }
  for (const hit of keywordHits) {
    const boost = KEYWORD_WEIGHT * (hit.bm25 / (hit.bm25 + KEYWORD_HALF));
    const known = scored.get(hit.id);
    if (known) known.score += boost;
    // Beyond the in-memory limit there is no vector to judge a keyword match against, so let it through
    else scored.set(hit.id, { m: memories.get(hit.id) ?? toCached(hit), score: MIN_SCORE + boost });
  }

  // Silently missing something like an allergy is worse than showing a doubtful match, so if
  // nothing is confident, offer the closest few separately and let the caller judge.
  const sorted = [...scored.values()].filter(x => x.score >= WEAK_SCORE).sort((a, b) => b.score - a.score);
  const confident = sorted.filter(x => x.score >= MIN_SCORE);
  const now = Date.now();
  const ranked = (confident.length ? confident.slice(0, p.limit + 30) : sorted.slice(0, WEAK_LIMIT))
    .map(({ m, score }) => {
      const staleness = m.memory_class === 'working_state'
        ? Math.min(STALE_MAX, STALE_PER_DAY * ((now - m.updated_at) / MS_PER_DAY)) : 0;
      return { m, score: score + IMPORTANCE_WEIGHT * (m.importance - 3) - staleness };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, p.limit)
    .map(({ m, score }) => present(m, score));

  if (confident.length) return { results: ranked };
  return { results: [], ...(ranked.length ? { weak_matches: ranked } : {}) };
}

export function keywordSearch(db: D1Database, p: RecallParams, fts: string): D1PreparedStatement {
  const where = buildFilter(p);
  return db.prepare(
    `SELECT ${COLUMNS}, NULL AS vector, -bm25(memories_fts) AS bm25
     FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
     WHERE memories_fts MATCH ? AND ${where.sql} ORDER BY bm25 DESC LIMIT ${KEYWORD_CANDIDATES}`
  ).bind(fts, ...where.args);
}

// The same filters twice: in SQL for keyword hits, and here for memories already in RAM
function matches(m: CachedMemory, p: RecallParams): boolean {
  return (p.include_history || !m.superseded_by) &&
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

/**
 * Existing current memories at the same level that say something close to this. Stored vectors come from
 * a different model than `v`, which is fine for ranking but blurry for "are these the same?", so the
 * nearest few are re-encoded and compared like with like.
 */
export function findSimilar(
  memories: Map<string, CachedMemory>, v: Float32Array, at: { agent_id: string; scope: Scope; scope_id: string }, minSimilarity: number
): { id: string; summary: string; similarity: number }[] {
  const nearest = [];
  for (const m of memories.values()) {
    if (!m.vector || m.superseded_by || m.memory_class !== 'long_term') continue;
    if (m.agent_id !== at.agent_id || m.scope !== at.scope || m.scope_id !== at.scope_id) continue;
    nearest.push({ m, score: cosine(v, m) });
  }
  return nearest
    .sort((a, b) => b.score - a.score)
    .slice(0, SIMILAR_SHORTLIST)
    .map(({ m }) => {
      const own = encode(m.summary);
      return { id: m.id, summary: m.summary, similarity: own ? Math.round(similarity(v, own) * 100) / 100 : 0 };
    })
    .filter(x => x.similarity >= minSimilarity)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, 3);
}
