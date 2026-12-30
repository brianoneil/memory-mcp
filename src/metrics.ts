import { ulid } from 'ulid';
import { VECTORS } from './embed.js';

const MS_PER_DAY = 86_400_000;
const RETENTION_DAYS = 90;
const FOLLOW_UP_MS = 30 * 60_000;

export interface Event {
  op: string;
  agent_id?: string;
  ok: boolean;
  latency_ms: number;
  detail?: Record<string, unknown>;
  id?: string;
}

/** Metrics must never break or slow the operation they describe, so failures are only logged. */
export async function record(db: D1Database, e: Event): Promise<void> {
  try {
    await db
      .prepare(`INSERT INTO events (id, ts, op, agent_id, ok, latency_ms, detail) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .bind(e.id ?? ulid(), Date.now(), e.op, e.agent_id ?? null, e.ok ? 1 : 0, e.latency_ms, JSON.stringify(e.detail ?? {}))
      .run();
  } catch (err) {
    console.error('Could not record metric', e.op, err);
  }
}

export async function pruneEvents(db: D1Database): Promise<number> {
  const r = await db.prepare(`DELETE FROM events WHERE ts < ?`).bind(Date.now() - RETENTION_DAYS * MS_PER_DAY).run();
  return r.meta.changes;
}

export const percentile = (sorted: number[], p: number): number | null =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]! : null;

const ratio = (n: number, d: number): number | null => (d ? Math.round((n / d) * 1000) / 1000 : null);

interface EventRow { ts: number; op: string; agent_id: string | null; ok: number; latency_ms: number; detail: string }

const parseDetail = (detail: string): Record<string, any> => {
  try { return JSON.parse(detail); } catch { return {}; }
};

/** A recall counts only when it had a query, the same rule the longer windows use. */
const isSearch = (op: string, detail: Record<string, any>): boolean =>
  op === 'recall_memories' && detail.query !== undefined && detail.query !== null;

const ids = (value: unknown): string[] => (Array.isArray(value) ? value.map(String) : []);

/** One bucket of traffic. `empty` includes `weak_only`, so hits + empty is every search. */
export interface TrafficBucket {
  t: number;
  ops: number;
  errors: number;
  searches: number;
  hits: number;
  weak_only: number;
  empty: number;
  writes: number;
  feedback: number;
  helpful: number;
  p50_ms: number | null;
  p95_ms: number | null;
}

type MutableBucket = TrafficBucket & { times: number[] };

function newBucket(t: number): MutableBucket {
  return {
    t, ops: 0, errors: 0, searches: 0, hits: 0, weak_only: 0, empty: 0, writes: 0, feedback: 0, helpful: 0,
    p50_ms: null, p95_ms: null, times: [],
  };
}

/** Finalises a bucket: sorts once, then takes the two percentiles. */
function finish(b: MutableBucket): TrafficBucket {
  const { times, ...rest } = b;
  const sorted = times.sort((x, y) => x - y);
  return { ...rest, p50_ms: percentile(sorted, 0.5), p95_ms: percentile(sorted, 0.95) };
}

const WRITES = new Set(['store_memory', 'update_memory', 'update_working_state']);

/**
 * What the dashboard sidebar shows. The live push sends this with every snapshot, so a new agent or a
 * deleted memory appears without a reload, and the REST endpoints read the same queries.
 */
export async function getSidebar(db: D1Database) {
  const [totals, importance, agents] = await db.batch<any>([
    db.prepare(`SELECT COUNT(*) AS total, COUNT(DISTINCT agent_id) AS agents FROM memories`),
    db.prepare(`SELECT importance, COUNT(*) AS count FROM memories GROUP BY importance ORDER BY importance`),
    db.prepare(
      `SELECT agent_id, COUNT(*) AS count, SUM(memory_class = 'working_state') AS working_state_count,
              MAX(updated_at) AS last_active, AVG(importance) AS avg_importance
       FROM memories GROUP BY agent_id ORDER BY count DESC`
    ),
  ]);
  return {
    stats: {
      total_memories: totals!.results[0]?.total ?? 0,
      total_agents: totals!.results[0]?.agents ?? 0,
      by_importance: importance!.results,
    },
    agents: agents!.results,
  };
}

/** Adds one event to a bucket. Shared by the live view and the longer windows so their numbers agree. */
function apply(b: MutableBucket, row: Pick<EventRow, 'op' | 'ok' | 'latency_ms' | 'detail'>): Record<string, any> {
  const detail = parseDetail(row.detail);
  b.ops++;
  b.times.push(row.latency_ms);
  if (!row.ok) b.errors++;
  if (WRITES.has(row.op)) b.writes++;
  if (isSearch(row.op, detail)) {
    b.searches++;
    if (ids(detail.ids).length) b.hits++;
    else {
      b.empty++;
      if (ids(detail.weak_ids).length) b.weak_only++;
    }
  }
  if (row.op === 'recall_feedback') {
    b.feedback++;
    if (detail.helpful === true) b.helpful++;
  }
  return detail;
}

const LIVE_ROW_LIMIT = 5_000;
const LIVE_FEED = 30;

/** Recent traffic, for a dashboard that polls. Bounded so polling never scans the whole table. */
export async function getLive(db: D1Database, minutes: number) {
  const now = Date.now();
  const bucketMs = 60_000;
  // Buckets line up with the clock face, so nothing shifts under the chart between pushes
  const since = Math.floor(now / bucketMs) * bucketMs - (minutes - 1) * bucketMs;
  const { results } = await db
    .prepare(`SELECT ts, op, agent_id, ok, latency_ms, detail FROM events WHERE ts >= ? ORDER BY ts DESC LIMIT ${LIVE_ROW_LIMIT}`)
    .bind(since)
    .all<EventRow>();

  const buckets = Array.from({ length: minutes }, (_, i) => newBucket(since + i * bucketMs));
  const total = newBucket(since);
  const byOp = new Map<string, { count: number; errors: number; times: number[] }>();
  const memoryHits = new Map<string, { hits: number; weak: number }>();
  const feed: Array<{ ts: number; op: string; agent_id: string | null; ok: boolean; latency_ms: number; detail: Record<string, any> }> = [];

  for (const row of results) {
    const index = Math.min(minutes - 1, Math.max(0, Math.floor((row.ts - since) / bucketMs)));
    const detail = apply(buckets[index]!, row);
    apply(total, row);

    const op = byOp.get(row.op) ?? { count: 0, errors: 0, times: [] };
    op.count++;
    if (!row.ok) op.errors++;
    op.times.push(row.latency_ms);
    byOp.set(row.op, op);

    if (isSearch(row.op, detail)) {
      for (const id of ids(detail.ids)) {
        const m = memoryHits.get(id) ?? { hits: 0, weak: 0 };
        m.hits++;
        memoryHits.set(id, m);
      }
      for (const id of ids(detail.weak_ids)) {
        const m = memoryHits.get(id) ?? { hits: 0, weak: 0 };
        m.weak++;
        memoryHits.set(id, m);
      }
    }
    if (feed.length < LIVE_FEED) {
      feed.push({ ts: row.ts, op: row.op, agent_id: row.agent_id, ok: row.ok === 1, latency_ms: row.latency_ms, detail });
    }
  }

  const ranked = [...memoryHits]
    .sort((a, b) => b[1].hits - a[1].hits || b[1].weak - a[1].weak)
    .slice(0, 8);
  const top = ranked.length
    ? (await db
      .prepare(`SELECT id, summary, agent_id FROM memories WHERE id IN (${ranked.map(() => '?').join(',')})`)
      .bind(...ranked.map(([id]) => id))
      .all<{ id: string; summary: string; agent_id: string }>()).results
    : [];
  const known = new Map(top.map(m => [m.id, m]));

  const settled = finish(total);
  return {
    window_minutes: minutes,
    bucket_ms: bucketMs,
    since,
    buckets: buckets.map(finish),
    totals: {
      ...(({ t, ...rest }) => rest)(settled),
      hit_rate: ratio(settled.hits, settled.searches),
      helpful_rate: ratio(settled.helpful, settled.feedback),
    },
    by_op: [...byOp]
      .map(([op, o]) => {
        const times = o.times.sort((a, b) => a - b);
        return { op, count: o.count, error_rate: ratio(o.errors, o.count), p50_ms: percentile(times, 0.5), p95_ms: percentile(times, 0.95) };
      })
      .sort((a, b) => b.count - a.count),
    // Memories that were deleted since are dropped: a row with no name tells the reader nothing
    top_memories: ranked
      .filter(([id]) => known.has(id))
      .map(([id, m]) => ({ id, hits: m.hits, weak: m.weak, summary: known.get(id)!.summary, agent_id: known.get(id)!.agent_id })),
    events: feed,
    // Rides along so the sidebar (totals, importance bars, agent list) follows along live
    sidebar: await getSidebar(db),
  };
}

export async function getMetrics(db: D1Database, days: number) {
  const since = Date.now() - days * MS_PER_DAY;
  // Hourly for a day, else daily; 90 days in 3-day buckets so the chart stays readable
  const bucketMs = days === 1 ? 3_600_000 : days <= 7 ? 21_600_000 : days <= 30 ? MS_PER_DAY : 3 * MS_PER_DAY;
  const recalls = `op = 'recall_memories' AND ok = 1 AND json_extract(detail, '$.query') IS NOT NULL AND ts >= ?`;
  const [latencies, recall, feedback, misses, writes, memory, levels, importance, review, traffic, topRecalled] = await db.batch<any>([
    db.prepare(`SELECT op, ok, latency_ms FROM events WHERE ts >= ? ORDER BY ts DESC LIMIT 50000`).bind(since),
    db.prepare(
      `SELECT COUNT(*) AS searches,
              SUM(json_array_length(detail, '$.ids') = 0) AS empty,
              AVG(json_extract(detail, '$.top_score')) AS avg_top_score,
              SUM(EXISTS (SELECT 1 FROM events g WHERE g.op = 'get_memory' AND g.agent_id = r.agent_id
                            AND g.ts BETWEEN r.ts AND r.ts + ${FOLLOW_UP_MS}
                            AND json_extract(g.detail, '$.id') IN (SELECT value FROM json_each(r.detail, '$.ids')))) AS opened,
              SUM(EXISTS (SELECT 1 FROM events g WHERE g.op = 'get_memory' AND g.agent_id = r.agent_id
                            AND g.ts BETWEEN r.ts AND r.ts + ${FOLLOW_UP_MS}
                            AND json_extract(g.detail, '$.id') IN (SELECT value FROM json_each(r.detail, '$.weak_ids')))) AS weak_opened
       FROM events r WHERE ${recalls}`
    ).bind(since),
    db.prepare(
      `SELECT COUNT(*) AS total, SUM(json_extract(detail, '$.helpful') = 1) AS helpful
       FROM events WHERE op = 'recall_feedback' AND ok = 1 AND ts >= ?`
    ).bind(since),
    db.prepare(
      `SELECT ts, agent_id, json_extract(detail, '$.query') AS query FROM events r
       WHERE ${recalls} AND json_array_length(detail, '$.ids') = 0 ORDER BY ts DESC LIMIT 10`
    ).bind(since),
    db.prepare(
      `SELECT SUM(json_extract(detail, '$.stored') = 1) AS stored,
              SUM(json_extract(detail, '$.duplicate') = 1) AS duplicates_blocked,
              SUM(json_extract(detail, '$.similar') > 0) AS similar_flagged,
              SUM(CASE op WHEN 'supersede_memory' THEN 1 ELSE COALESCE(json_extract(detail, '$.superseded'), 0) END) AS superseded
       FROM events WHERE op IN ('store_memory', 'supersede_memory') AND ok = 1 AND ts >= ?`
    ).bind(since),
    db.prepare(
      `SELECT SUM(superseded_by IS NULL) AS current, SUM(superseded_by IS NOT NULL) AS superseded,
              (SELECT COUNT(*) FROM memories_archive) AS archived,
              SUM(id NOT IN (SELECT memory_id FROM memory_embeddings WHERE model = ?)) AS awaiting_vectors,
              SUM(superseded_by IS NULL AND id NOT IN (
                SELECT j.value FROM events e, json_each(e.detail, '$.ids') j
                WHERE e.op IN ('recall_memories', 'start_session') AND e.ts >= ?)) AS not_recalled
       FROM memories`
    ).bind(VECTORS, since),
    db.prepare(`SELECT scope, COUNT(*) AS count FROM memories WHERE superseded_by IS NULL GROUP BY scope`),
    db.prepare(`SELECT importance, COUNT(*) AS count FROM memories WHERE superseded_by IS NULL GROUP BY importance`),
    db.prepare(`SELECT kind, status, COUNT(*) AS count FROM consolidation_proposals WHERE created_at >= ? GROUP BY kind, status`).bind(since),
    db.prepare(
      `SELECT (ts / ${bucketMs}) * ${bucketMs} AS t, COUNT(*) AS ops, SUM(ok = 0) AS errors,
              SUM(op = 'recall_memories' AND json_extract(detail, '$.query') IS NOT NULL AND json_array_length(detail, '$.ids') > 0) AS hits,
              SUM(op = 'recall_memories' AND json_extract(detail, '$.query') IS NOT NULL AND json_array_length(detail, '$.ids') = 0
                  AND COALESCE(json_array_length(detail, '$.weak_ids'), 0) > 0) AS weak_only,
              SUM(op = 'recall_memories' AND json_extract(detail, '$.query') IS NOT NULL AND json_array_length(detail, '$.ids') = 0) AS empty,
              SUM(op IN ('store_memory', 'update_memory', 'update_working_state')) AS writes,
              SUM(op = 'recall_feedback') AS feedback,
              SUM(op = 'recall_feedback' AND json_extract(detail, '$.helpful') = 1) AS helpful
       FROM events WHERE ts >= ? GROUP BY t ORDER BY t`
    ).bind(since),
    db.prepare(
      `SELECT j.value AS id, COUNT(*) AS hits, MAX(m.summary) AS summary, MAX(m.agent_id) AS agent_id
       FROM events e, json_each(e.detail, '$.ids') j
       JOIN memories m ON m.id = j.value
       WHERE e.op = 'recall_memories' AND e.ok = 1 AND e.ts >= ?
       GROUP BY j.value ORDER BY hits DESC LIMIT 8`
    ).bind(since),
  ]).then(rs => rs.map(r => r.results as any[]));

  const byOp = new Map<string, { errors: number; times: number[] }>();
  for (const e of latencies!) {
    const o = byOp.get(e.op) ?? { errors: 0, times: [] };
    o.times.push(e.latency_ms);
    if (!e.ok) o.errors++;
    byOp.set(e.op, o);
  }

  const r = recall![0], f = feedback![0], w = writes![0], m = memory![0];
  const decided = (statuses: string[]) => review!.filter(x => statuses.includes(x.status)).reduce((a, x) => a + x.count, 0);
  return {
    days,
    operations: [...byOp].map(([op, o]) => {
      const t = o.times.sort((a, b) => a - b);
      return { op, count: t.length, error_rate: ratio(o.errors, t.length), p50_ms: percentile(t, 0.5), p95_ms: percentile(t, 0.95) };
    }).sort((a, b) => b.count - a.count),
    recall: {
      searches: r.searches,
      empty_rate: ratio(r.empty ?? 0, r.searches),
      opened_rate: ratio(r.opened ?? 0, r.searches - (r.empty ?? 0)),
      // Weak matches that turned out useful: if this grows, MIN_SCORE is too strict
      weak_opened: r.weak_opened ?? 0,
      helpful_rate: ratio(f.helpful ?? 0, f.total),
      feedback_count: f.total,
      avg_top_score: r.avg_top_score === null ? null : Math.round(r.avg_top_score * 1000) / 1000,
      recent_empty: misses,
    },
    writes: {
      stored: w.stored ?? 0, duplicates_blocked: w.duplicates_blocked ?? 0,
      similar_flagged: w.similar_flagged ?? 0, superseded: w.superseded ?? 0,
    },
    memories: {
      current: m.current ?? 0, superseded: m.superseded ?? 0, archived: m.archived,
      awaiting_vectors: m.awaiting_vectors ?? 0, not_recalled: m.not_recalled ?? 0,
      by_level: levels, by_importance: importance,
    },
    review: {
      proposals: review,
      approval_rate: ratio(decided(['applied']), decided(['applied', 'rejected', 'undone'])),
    },
    // Every bucket on the axis, including the quiet ones, so a gap reads as zero traffic rather than no data
    series: { bucket_ms: bucketMs, buckets: fillBuckets(traffic!, bucketMs, since) },
    top_recalled: topRecalled!,
  };
}

/** Pads the buckets the query returned with the empty ones it left out. */
function fillBuckets(rows: any[], bucketMs: number, since: number): TrafficBucket[] {
  const known = new Map<number, any>(rows.map(row => [row.t, row]));
  const buckets: TrafficBucket[] = [];
  const start = Math.floor(since / bucketMs) * bucketMs;
  for (let t = start; t <= Date.now(); t += bucketMs) {
    const row = known.get(t);
    buckets.push({
      t,
      ops: row?.ops ?? 0,
      errors: row?.errors ?? 0,
      hits: row?.hits ?? 0,
      weak_only: row?.weak_only ?? 0,
      empty: row?.empty ?? 0,
      searches: (row?.hits ?? 0) + (row?.empty ?? 0),
      writes: row?.writes ?? 0,
      feedback: row?.feedback ?? 0,
      helpful: row?.helpful ?? 0,
      p50_ms: null,
      p95_ms: null,
    });
  }
  return buckets;
}
