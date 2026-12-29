import { EMBED_MODEL, Vector, decodeVector, embedQuery, similarity } from './embed.js';
import { MemoryClass, Scope, Source, Viewer } from './types.js';

const MS_PER_DAY = 86_400_000;

// Tuned with `npm run eval`; change these only with a before/after run.
const KEYWORD_WEIGHT = 0.2;
const KEYWORD_HALF = 8;          // bm25 score that earns half the keyword weight
const IMPORTANCE_WEIGHT = 0.02;  // per step from 3: a tie-breaker, never enough to beat relevance
const STALE_PER_DAY = 0.005;     // working_state only
const STALE_MAX = 0.1;
export const MIN_SCORE = 0.28;   // below this, a match is not confident
const WEAK_SCORE = 0.15;         // floor for the "closest we have" fallback
const WEAK_LIMIT = 3;
const KEYWORD_CANDIDATES = 50;
const MAX_VECTORS = 5000;        // most recently updated memories compared per query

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
  mode: 'browse' | 'hybrid' | 'keyword';
  degraded?: string; // why semantic search was unavailable
}

type Row = Omit<RecalledMemory, 'tags' | 'score' | 'staleness_days' | 'superseded_by' | 'scope_id'> & {
  tags: string; updated_at: number; superseded_by: string | null; scope_id: string;
};
type Clause = { sql: string; args: (string | number)[] };

/** The single definition of which memories a viewer may see in recall. */
export function visibleTo(v: Viewer, crossAgent = false): Clause {
  if (crossAgent && v.admin) return { sql: '1=1', args: [] };
  const parts = [`m.scope = 'shared'`, `(m.scope = 'agent' AND m.agent_id = ?)`];
  const args: string[] = [v.agent_id];
  if (v.project) { parts.push(`(m.scope = 'project' AND m.scope_id = ?)`); args.push(v.project); }
  if (v.session_id) {
    parts.push(`(m.scope = 'session' AND m.agent_id = ? AND m.scope_id = ?)`);
    args.push(v.agent_id, v.session_id);
  }
  return { sql: `(${parts.join(' OR ')})`, args };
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

export async function recall(db: D1Database, ai: Ai, p: RecallParams): Promise<RecallResult> {
  const where = buildFilter(p);
  const columns = `m.id, m.agent_id, m.summary, m.tags, m.importance, m.memory_class, m.scope, m.scope_id,
                   m.source, m.created_at, m.updated_at, m.superseded_by`;

  if (!p.query?.trim()) {
    const { results } = await db
      .prepare(
        `SELECT ${columns} FROM memories m WHERE ${where.sql}
         ORDER BY CASE m.memory_class WHEN 'long_term' THEN 0 ELSE 1 END, m.importance DESC, m.updated_at DESC LIMIT ?`
      )
      .bind(...where.args, p.limit)
      .all<Row>();
    return { mode: 'browse', results: results.map(r => present(r)) };
  }

  const fts = toFtsQuery(p.query);
  let degraded: string | undefined;
  const [queryVector, keywordRows, vectorRows] = await Promise.all([
    embedQuery(ai, p.query).catch(e => { degraded = e instanceof Error ? e.message : String(e); return null; }),
    fts
      ? db.prepare(
          `SELECT m.id, -bm25(memories_fts) AS bm25 FROM memories_fts JOIN memories m ON m.rowid = memories_fts.rowid
           WHERE memories_fts MATCH ? AND ${where.sql} ORDER BY bm25 DESC LIMIT ${KEYWORD_CANDIDATES}`
        ).bind(fts, ...where.args).all<{ id: string; bm25: number }>()
      : null,
    db.prepare(
      `SELECT m.id, e.vector FROM memories m JOIN memory_embeddings e ON e.memory_id = m.id AND e.model = ?
       WHERE ${where.sql} ORDER BY m.updated_at DESC LIMIT ${MAX_VECTORS}`
    ).bind(EMBED_MODEL, ...where.args).all<{ id: string; vector: string }>(),
  ]);

  const relevance = new Map<string, number>();
  if (queryVector) {
    for (const r of vectorRows.results) relevance.set(r.id, similarity(queryVector, decodeVector(r.vector)));
  }
  for (const r of keywordRows?.results ?? []) {
    const boost = KEYWORD_WEIGHT * (r.bm25 / (r.bm25 + KEYWORD_HALF));
    // Without a vector there is nothing to judge a keyword match against, so let it through
    relevance.set(r.id, (relevance.get(r.id) ?? MIN_SCORE) + boost);
  }

  // Silently missing something like an allergy is worse than showing a doubtful match, so if
  // nothing is confident, offer the closest few separately and let the caller judge.
  const sorted = [...relevance].sort((a, b) => b[1] - a[1]);
  const confident = sorted.filter(([, score]) => score >= MIN_SCORE);
  const weak = confident.length === 0;
  const candidates = weak
    ? sorted.filter(([, score]) => score >= WEAK_SCORE).slice(0, WEAK_LIMIT)
    : confident.slice(0, p.limit + 30); // room for importance and staleness to reorder near-ties

  const { results: rows } = await db
    .prepare(`SELECT ${columns} FROM memories m WHERE m.id IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(candidates.map(([id]) => id)))
    .all<Row>();

  const now = Date.now();
  const ranked = rows
    .map(r => {
      const staleness = r.memory_class === 'working_state'
        ? Math.min(STALE_MAX, STALE_PER_DAY * ((now - r.updated_at) / MS_PER_DAY)) : 0;
      return { r, score: relevance.get(r.id)! + IMPORTANCE_WEIGHT * (r.importance - 3) - staleness };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, p.limit);

  return {
    mode: queryVector ? 'hybrid' : 'keyword',
    ...(degraded ? { degraded } : {}),
    results: weak ? [] : ranked.map(({ r, score }) => present(r, score)),
    ...(weak && ranked.length ? { weak_matches: ranked.map(({ r, score }) => present(r, score)) } : {}),
  };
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

function present(r: Row, score?: number): RecalledMemory {
  return {
    id: r.id,
    agent_id: r.agent_id,
    summary: r.summary,
    tags: JSON.parse(r.tags) as string[],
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

/** Existing current memories at the same level that say something close to this. */
export async function findSimilar(
  db: D1Database,
  v: Vector,
  at: { agent_id: string; scope: Scope; scope_id: string },
  minSimilarity: number
): Promise<{ id: string; summary: string; similarity: number }[]> {
  const { results } = await db
    .prepare(
      `SELECT m.id, m.summary, e.vector FROM memories m JOIN memory_embeddings e ON e.memory_id = m.id AND e.model = ?
       WHERE m.agent_id = ? AND m.scope = ? AND m.scope_id = ? AND m.memory_class = 'long_term' AND m.superseded_by IS NULL
       ORDER BY m.updated_at DESC LIMIT ${MAX_VECTORS}`
    )
    .bind(EMBED_MODEL, at.agent_id, at.scope, at.scope_id)
    .all<{ id: string; summary: string; vector: string }>();
  return results
    .map(r => ({ id: r.id, summary: r.summary, similarity: Math.round(similarity(v, decodeVector(r.vector)) * 100) / 100 }))
    .filter(r => r.similarity >= minSimilarity)
    .sort((a, b) => b.similarity - a.similarity)
    .slice(0, 3);
}
