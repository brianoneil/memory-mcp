import { ulid } from 'ulid';
import { EMBED_MODEL } from './embed.js';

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

export async function getMetrics(db: D1Database, days: number) {
  const since = Date.now() - days * MS_PER_DAY;
  const recalls = `op = 'recall_memories' AND ok = 1 AND json_extract(detail, '$.query') IS NOT NULL AND ts >= ?`;
  const [latencies, recall, feedback, misses, writes, memory, levels, importance, review, daily] = await db.batch<any>([
    db.prepare(`SELECT op, ok, latency_ms FROM events WHERE ts >= ? ORDER BY ts DESC LIMIT 50000`).bind(since),
    db.prepare(
      `SELECT COUNT(*) AS searches,
              SUM(json_array_length(detail, '$.ids') = 0) AS empty,
              SUM(json_extract(detail, '$.degraded') IS NOT NULL) AS degraded,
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
              SUM(id NOT IN (SELECT memory_id FROM memory_embeddings WHERE model = ?)) AS missing_vectors,
              SUM(superseded_by IS NULL AND id NOT IN (
                SELECT j.value FROM events e, json_each(e.detail, '$.ids') j
                WHERE e.op IN ('recall_memories', 'start_session') AND e.ts >= ?)) AS not_recalled
       FROM memories`
    ).bind(EMBED_MODEL, since),
    db.prepare(`SELECT scope, COUNT(*) AS count FROM memories WHERE superseded_by IS NULL GROUP BY scope`),
    db.prepare(`SELECT importance, COUNT(*) AS count FROM memories WHERE superseded_by IS NULL GROUP BY importance`),
    db.prepare(`SELECT kind, status, COUNT(*) AS count FROM consolidation_proposals WHERE created_at >= ? GROUP BY kind, status`).bind(since),
    db.prepare(
      `SELECT date(ts / 1000, 'unixepoch') AS day, COUNT(*) AS operations,
              SUM(op = 'recall_memories') AS recalls, SUM(op IN ('store_memory', 'update_memory', 'update_working_state')) AS writes,
              SUM(ok = 0) AS errors
       FROM events WHERE ts >= ? GROUP BY day ORDER BY day`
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
      degraded_rate: ratio(r.degraded ?? 0, r.searches),
      avg_top_score: r.avg_top_score === null ? null : Math.round(r.avg_top_score * 1000) / 1000,
      recent_empty: misses,
    },
    writes: {
      stored: w.stored ?? 0, duplicates_blocked: w.duplicates_blocked ?? 0,
      similar_flagged: w.similar_flagged ?? 0, superseded: w.superseded ?? 0,
    },
    memories: {
      current: m.current ?? 0, superseded: m.superseded ?? 0, archived: m.archived,
      missing_vectors: m.missing_vectors ?? 0, not_recalled: m.not_recalled ?? 0,
      by_level: levels, by_importance: importance,
    },
    review: {
      proposals: review,
      approval_rate: ratio(decided(['applied']), decided(['applied', 'rejected', 'undone'])),
    },
    daily,
  };
}
