import { createKey, listKeys, revokeKey } from './auth.js';
import { consolidationDetail, runConsolidation } from './consolidate.js';
import { deleteMemory, getMemory, updateMemory } from './db.js';
import { embedMissing } from './embed.js';
import { getLive, getMetrics, record } from './metrics.js';
import { ProposalStatus, applyProposal, listProposals, rejectProposal, undoProposal } from './proposals.js';
import { recall } from './search.js';
import { Env, UserError, Viewer } from './types.js';

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}

/** REST API behind the dashboard. The caller has already checked for the admin key. */
export async function handleApi(request: Request, env: Env, pathname: string): Promise<Response | null> {
  try {
    return await route(request, env, pathname);
  } catch (e) {
    if (e instanceof UserError) return json({ error: e.message }, 400);
    console.error(request.method, pathname, e);
    return json({ error: 'Internal error' }, 500);
  }
}

async function route(request: Request, env: Env, pathname: string): Promise<Response | null> {
  const { DB: db, AI: ai } = env;
  const params = new URL(request.url).searchParams;
  const route = `${request.method} ${pathname}`;
  const number = (name: string, fallback: number, max: number) => {
    const n = parseInt(params.get(name) ?? '', 10);
    return Number.isFinite(n) ? Math.min(max, Math.max(1, n)) : fallback;
  };
  const admin: Viewer = { agent_id: params.get('agent_id') ?? 'admin', admin: true, can_share: true };

  if (route === 'GET /api/agents') {
    const { results } = await db.prepare(
      `SELECT agent_id, COUNT(*) as count, SUM(memory_class = 'working_state') as working_state_count,
              MAX(updated_at) as last_active, AVG(importance) as avg_importance
       FROM memories GROUP BY agent_id ORDER BY count DESC`
    ).all();
    return json(results);
  }

  if (route === 'GET /api/stats') {
    const [totals, byImportance] = await db.batch<any>([
      db.prepare(`SELECT COUNT(*) as total, COUNT(DISTINCT agent_id) as agents FROM memories`),
      db.prepare(`SELECT importance, COUNT(*) as count FROM memories GROUP BY importance ORDER BY importance`),
    ]);
    return json({
      total_memories: totals!.results[0].total, total_agents: totals!.results[0].agents, by_importance: byImportance!.results,
    });
  }

  if (route === 'GET /api/metrics') return json(await getMetrics(db, number('days', 7, 90)));

  // Polled every few seconds by the dashboard, so it reads only a short window
  if (route === 'GET /api/live') return json(await getLive(db, number('minutes', 30, 60)));

  // Searching uses the same engine agents do, so the dashboard shows what they would get
  if (route === 'GET /api/memories') {
    const query = params.get('query')?.trim();
    const agentId = params.get('agent_id');
    const limit = number('limit', 50, 200);
    if (query) {
      const r = await recall(db, { viewer: admin, query, cross_agent: true, include_history: true, limit: 200 });
      return json((r.weak_matches ?? r.results).filter(m => !agentId || m.agent_id === agentId).slice(0, limit));
    }
    const { results } = await db.prepare(
      `SELECT id, agent_id, summary, tags, importance, memory_class, scope, scope_id, source, superseded_by, created_at, updated_at
       FROM memories ${agentId ? 'WHERE agent_id = ?' : ''}
       ORDER BY superseded_by IS NOT NULL, importance DESC, updated_at DESC LIMIT ?`
    ).bind(...(agentId ? [agentId] : []), limit).all<{ tags: string }>();
    return json(results.map(r => ({ ...r, tags: JSON.parse(r.tags) })));
  }

  const memoryId = pathname.match(/^\/api\/memory\/([^/]+)$/)?.[1];
  if (memoryId) {
    if (request.method === 'GET') {
      const memory = await getMemory(db, admin, memoryId);
      return memory ? json(memory) : json({ error: 'Not found' }, 404);
    }
    if (request.method === 'DELETE') return json({ deleted: await deleteMemory(db, admin, memoryId) });
    if (request.method === 'PUT') {
      const body = (await request.json()) as Record<string, unknown>;
      const importance = body.importance === undefined ? undefined : Number(body.importance);
      if (importance !== undefined && !(Number.isInteger(importance) && importance >= 1 && importance <= 5)) {
        throw new UserError('importance must be a whole number from 1 to 5');
      }
      const updated = await updateMemory(db, admin, memoryId, {
        content: body.content === undefined ? undefined : String(body.content),
        summary: body.summary === undefined ? undefined : String(body.summary),
        exchange: body.exchange === undefined ? undefined : String(body.exchange),
        tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
        importance,
      });
      if (updated) await embedMissing(db, ai).catch(() => 0);
      return updated ? json({ updated }) : json({ error: 'Not found' }, 404);
    }
  }

  if (route === 'GET /api/consolidation-history') {
    const agentId = params.get('agent_id');
    const { results } = await db
      .prepare(`SELECT * FROM consolidation_runs ${agentId ? 'WHERE agent_id = ?' : ''} ORDER BY started_at DESC LIMIT 20`)
      .bind(...(agentId ? [agentId] : []))
      .all();
    return json(results);
  }

  if (route === 'GET /api/proposals') {
    return json(await listProposals(db, (params.get('status') ?? 'pending') as ProposalStatus, params.get('agent_id')));
  }

  const proposal = pathname.match(/^\/api\/proposals\/([^/]+)\/(apply|reject|undo)$/);
  if (proposal && request.method === 'POST') {
    const action = { apply: applyProposal, reject: rejectProposal, undo: undoProposal }[proposal[2] as 'apply' | 'reject' | 'undo'];
    const started = Date.now();
    const result = await action(db, proposal[1]!);
    // Merged or restored memories need vectors; if the AI is down, the daily job retries
    if (result.ok) await embedMissing(db, ai).catch(() => 0);
    await record(db, { op: `proposal_${proposal[2]}`, ok: result.ok, latency_ms: Date.now() - started, detail: { id: proposal[1] } });
    return json(result, result.ok ? 200 : 409);
  }

  // Saves suggestions for review; never edits memories
  if (route === 'POST /api/consolidate') {
    const body = (await request.json()) as { agent_id?: string; dry_run?: boolean };
    const started = Date.now();
    const result = await runConsolidation(db, ai, body.agent_id ?? null, 'manual', body.dry_run ?? false);
    await record(db, {
      op: 'consolidate_memories', ok: result.status === 'completed', latency_ms: Date.now() - started, detail: consolidationDetail(result),
    });
    return json(result);
  }

  if (route === 'POST /api/embed-missing') return json({ embedded: await embedMissing(db, ai, 100) });

  if (route === 'GET /api/keys') return json(await listKeys(db));
  if (route === 'POST /api/keys') {
    const body = (await request.json()) as { agent_id?: unknown; can_share?: unknown };
    if (typeof body.agent_id !== 'string' || !body.agent_id.trim()) throw new UserError('agent_id is required');
    return json(await createKey(db, body.agent_id.trim(), body.can_share === true), 201);
  }
  const keyId = pathname.match(/^\/api\/keys\/([^/]+)$/)?.[1];
  if (keyId && request.method === 'DELETE') return json({ revoked: await revokeKey(db, keyId) });

  return null;
}
