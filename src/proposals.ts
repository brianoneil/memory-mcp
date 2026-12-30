import { ulid } from 'ulid';
import { Memory, MemoryRow, Scope, rowToMemory } from './types.js';

export type ProposalStatus = 'pending' | 'applied' | 'rejected' | 'stale' | 'undone';

export interface ProposalDraft {
  /** 'merge' combines duplicates; 'supersede' retires sources[0] in favour of sources[1]. */
  kind: 'merge' | 'supersede';
  reason: string;
  agent_id: string;
  scope: Scope;
  scope_id: string;
  group_id: string;
  sources: { id: string; updated_at: number }[];
  content: string;
  summary: string;
  tags: string[];
  importance: number;
  metadata: Record<string, unknown>;
  memory_created_at: number;
}

export interface Proposal extends ProposalDraft {
  id: string;
  run_id: string;
  status: ProposalStatus;
  merged_id: string | null;
  created_at: number;
  resolved_at: number | null;
}

export type ResolveResult = { ok: true; merged_id?: string } | { ok: false; error: string };

type ProposalRow = Omit<Proposal, 'sources' | 'tags' | 'metadata'> & {
  sources: string;
  tags: string;
  metadata: string;
};

const MEMORY_COLUMNS =
  'id, agent_id, content, summary, exchange, tags, importance, memory_class, metadata, created_at, updated_at, ' +
  'scope, scope_id, group_id, source, valid_from, superseded_by, superseded_at';

// True when every source still exists, is current, and is unedited since the AI read it.
const SOURCES_UNCHANGED = `
  (SELECT COUNT(*) FROM json_each(consolidation_proposals.sources) s
     JOIN memories m ON m.id = json_extract(s.value, '$.id')
                    AND m.updated_at = json_extract(s.value, '$.updated_at')
                    AND m.superseded_by IS NULL)
  = json_array_length(consolidation_proposals.sources)`;

function rowToProposal(row: ProposalRow): Proposal {
  return {
    ...row,
    sources: JSON.parse(row.sources) as Proposal['sources'],
    tags: JSON.parse(row.tags) as string[],
    metadata: JSON.parse(row.metadata) as Record<string, unknown>,
  };
}

async function getProposal(db: D1Database, id: string): Promise<Proposal | null> {
  const row = await db
    .prepare(`SELECT * FROM consolidation_proposals WHERE id = ?`)
    .bind(id)
    .first<ProposalRow>();
  return row ? rowToProposal(row) : null;
}

export async function saveProposals(db: D1Database, runId: string, drafts: ProposalDraft[]): Promise<void> {
  if (drafts.length === 0) return;
  const now = Date.now();
  await db.batch(
    drafts.map(d =>
      db.prepare(
        `INSERT INTO consolidation_proposals
           (id, run_id, agent_id, sources, content, summary, tags, importance, metadata, memory_created_at, created_at,
            kind, reason, scope, scope_id, group_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        ulid(), runId, d.agent_id, JSON.stringify(d.sources), d.content, d.summary,
        JSON.stringify(d.tags), d.importance, JSON.stringify(d.metadata), d.memory_created_at, now,
        d.kind, d.reason, d.scope, d.scope_id, d.group_id
      )
    )
  );
}

/** Retire pending proposals whose source memories were edited or deleted. */
export async function markStaleProposals(db: D1Database): Promise<void> {
  await db
    .prepare(
      `UPDATE consolidation_proposals SET status = 'stale', resolved_at = ?
       WHERE status = 'pending' AND NOT (${SOURCES_UNCHANGED})`
    )
    .bind(Date.now())
    .run();
}

/** Proposals with the full original memories, so a reviewer can compare them. */
export async function listProposals(
  db: D1Database,
  status: ProposalStatus,
  agentId: string | null
): Promise<(Proposal & { originals: Memory[] })[]> {
  await markStaleProposals(db);

  const agentFilter = agentId ? ` AND agent_id = ?` : '';
  const { results } = await db
    .prepare(
      `SELECT * FROM consolidation_proposals WHERE status = ?${agentFilter}
       ORDER BY created_at DESC, id DESC LIMIT 50`
    )
    .bind(...(agentId ? [status, agentId] : [status]))
    .all<ProposalRow>();
  if (results.length === 0) return [];

  const originals = await db.batch<MemoryRow>(
    results.map(p =>
      status === 'applied' && p.kind === 'merge'
        ? db.prepare(`SELECT ${MEMORY_COLUMNS} FROM memories_archive WHERE proposal_id = ?`).bind(p.id)
        : db.prepare(
            `SELECT ${MEMORY_COLUMNS} FROM memories
             WHERE id IN (SELECT json_extract(value, '$.id') FROM json_each(?))`
          ).bind(p.sources)
    )
  );
  return results.map((p, i) => ({
    ...rowToProposal(p),
    originals: (originals[i]?.results ?? []).map(rowToMemory),
  }));
}

/**
 * Archive the originals and store the merged memory, all in one transaction.
 * The first statement claims the proposal; the rest only act if that claim won,
 * so a concurrent edit or double-click cannot lose or duplicate anything.
 */
export async function applyProposal(db: D1Database, id: string): Promise<ResolveResult> {
  const kind = (await getProposal(db, id))?.kind;
  if (kind === 'supersede') {
    const [claim] = await db.batch([
      db.prepare(
        `UPDATE consolidation_proposals SET status = 'applied', resolved_at = ?
         WHERE id = ? AND status = 'pending' AND ${SOURCES_UNCHANGED}`
      ).bind(Date.now(), id),
      // Harmless if the claim lost: it can only repeat what an earlier apply already did
      db.prepare(
        `UPDATE memories SET (superseded_by, superseded_at) = (
           SELECT json_extract(sources, '$[1].id'), resolved_at FROM consolidation_proposals WHERE id = ?)
         WHERE superseded_by IS NULL AND id = (
           SELECT json_extract(sources, '$[0].id') FROM consolidation_proposals WHERE id = ? AND status = 'applied')`
      ).bind(id, id),
    ]);
    return claim?.meta.changes ? { ok: true } : explainFailure(db, id);
  }

  const mergedId = ulid();
  const now = Date.now();
  const claimed = `EXISTS (SELECT 1 FROM consolidation_proposals WHERE id = ? AND merged_id = ?)`;
  const sourceIds = `SELECT json_extract(s.value, '$.id')
                     FROM consolidation_proposals p, json_each(p.sources) s WHERE p.id = ?`;

  const [claim] = await db.batch([
    db.prepare(
      `UPDATE consolidation_proposals SET status = 'applied', merged_id = ?, resolved_at = ?
       WHERE id = ? AND status = 'pending' AND ${SOURCES_UNCHANGED}`
    ).bind(mergedId, now, id),
    db.prepare(
      `INSERT INTO memories_archive (${MEMORY_COLUMNS}, proposal_id, archived_at)
       SELECT ${MEMORY_COLUMNS}, ?, ? FROM memories WHERE id IN (${sourceIds}) AND ${claimed}`
    ).bind(id, now, id, id, mergedId),
    db.prepare(`DELETE FROM memories WHERE id IN (${sourceIds}) AND ${claimed}`).bind(id, id, mergedId),
    db.prepare(
      `INSERT INTO memories (${MEMORY_COLUMNS})
       SELECT merged_id, agent_id, content, summary,
              COALESCE((SELECT substr(group_concat(exchange, char(10)), 1, 20000) FROM memories_archive
                        WHERE proposal_id = consolidation_proposals.id AND exchange <> ''), ''),
              tags, importance, 'long_term', metadata, memory_created_at, resolved_at,
              scope, scope_id, group_id, 'consolidated', NULL, NULL, NULL
       FROM consolidation_proposals WHERE id = ? AND merged_id = ?`
    ).bind(id, mergedId),
  ]);
  return claim?.meta.changes ? { ok: true, merged_id: mergedId } : explainFailure(db, id);
}

async function explainFailure(db: D1Database, id: string): Promise<ResolveResult> {
  await markStaleProposals(db);
  const proposal = await getProposal(db, id);
  if (!proposal) return { ok: false, error: 'Proposal not found' };
  return {
    ok: false,
    error: proposal.status === 'stale'
      ? 'The original memories changed since this was proposed'
      : `Proposal is already ${proposal.status}`,
  };
}

export async function rejectProposal(db: D1Database, id: string): Promise<ResolveResult> {
  const result = await db
    .prepare(
      `UPDATE consolidation_proposals SET status = 'rejected', resolved_at = ? WHERE id = ? AND status = 'pending'`
    )
    .bind(Date.now(), id)
    .run();
  return result.meta.changes ? { ok: true } : { ok: false, error: 'No pending proposal with that ID' };
}

/** Reverse an applied proposal, unless what it produced has been changed since. */
export async function undoProposal(db: D1Database, id: string): Promise<ResolveResult> {
  if ((await getProposal(db, id))?.kind === 'supersede') {
    const [claim] = await db.batch([
      db.prepare(
        `UPDATE consolidation_proposals SET status = 'undone'
         WHERE id = ? AND status = 'applied' AND EXISTS (
           SELECT 1 FROM memories m WHERE m.id = json_extract(sources, '$[0].id')
             AND m.superseded_by = json_extract(sources, '$[1].id'))`
      ).bind(id),
      db.prepare(
        `UPDATE memories SET superseded_by = NULL, superseded_at = NULL
         WHERE id = (SELECT json_extract(sources, '$[0].id') FROM consolidation_proposals WHERE id = ? AND status = 'undone')
           AND superseded_by = (SELECT json_extract(sources, '$[1].id') FROM consolidation_proposals WHERE id = ?)`
      ).bind(id, id),
    ]);
    return claim?.meta.changes ? { ok: true } : { ok: false, error: 'Cannot undo: not applied, or the memory has since changed' };
  }

  const now = Date.now();
  const undone = `EXISTS (SELECT 1 FROM consolidation_proposals WHERE id = ? AND status = 'undone')`;

  const [claim] = await db.batch([
    db.prepare(
      `UPDATE consolidation_proposals SET status = 'undone'
       WHERE id = ? AND status = 'applied' AND EXISTS (
         SELECT 1 FROM memories m
         WHERE m.id = consolidation_proposals.merged_id AND m.updated_at = consolidation_proposals.resolved_at
           AND m.superseded_by IS NULL)`
    ).bind(id),
    db.prepare(
      `INSERT INTO memories (${MEMORY_COLUMNS})
       SELECT ${MEMORY_COLUMNS} FROM memories_archive WHERE proposal_id = ? AND ${undone}`
    ).bind(id, id),
    db.prepare(`DELETE FROM memories_archive WHERE proposal_id = ? AND ${undone}`).bind(id, id),
    db.prepare(
      `DELETE FROM memories WHERE id = (SELECT merged_id FROM consolidation_proposals WHERE id = ? AND status = 'undone')`
    ).bind(id),
    db.prepare(`UPDATE consolidation_proposals SET resolved_at = ? WHERE id = ? AND status = 'undone'`).bind(now, id),
  ]);
  return claim?.meta.changes
    ? { ok: true }
    : { ok: false, error: 'Cannot undo: not applied, or the merged memory has since been edited, merged or deleted' };
}
