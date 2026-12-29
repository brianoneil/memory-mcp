import { ulid } from 'ulid';
import { EMBED_MODEL, Vector, decodeVector, embedMissing, similarity } from './embed.js';
import { ProposalDraft, markStaleProposals, saveProposals } from './proposals.js';
import { Memory, MemoryRow, rowToMemory } from './types.js';

const REVIEW_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const MAX_GROUP = 8;
// Memories less alike than this are never sent to the AI. Tuned with `npm run eval`.
export const GROUP_THRESHOLD = 0.55;

export interface ConsolidationResult {
  run_id: string;
  agent_id: string | null;
  memories_reviewed: number;
  proposals: ProposalDraft[];
  groups_processed: number;
  groups_skipped: number;
  ai_errors: string[];
  status: 'completed' | 'failed';
  error?: string;
}

interface Review {
  merges: { sources: number[]; content: string; summary: string }[];
  conflicts: { pair: [number, number]; reason: string }[];
}

const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    merges: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          sources: { type: 'array', items: { type: 'integer' } },
          content: { type: 'string' },
          summary: { type: 'string' },
        },
        required: ['sources', 'content', 'summary'],
      },
    },
    conflicts: {
      type: 'array',
      items: {
        type: 'object',
        properties: { pair: { type: 'array', items: { type: 'integer' } }, reason: { type: 'string' } },
        required: ['pair', 'reason'],
      },
    },
  },
  required: ['merges', 'conflicts'],
};

/** Reject the whole group if anything is malformed, rather than guessing what the model meant. */
export function parseReview(response: unknown, groupSize: number): Review {
  let data = response;
  if (typeof data === 'string') {
    const json = data.match(/\{[\s\S]*\}/);
    if (!json) throw new Error('AI returned no JSON object');
    data = JSON.parse(json[0]);
  }
  const { merges, conflicts } = (data ?? {}) as Record<string, unknown>;
  if (!Array.isArray(merges) || !Array.isArray(conflicts)) throw new Error('AI returned the wrong JSON shape');

  const used = new Set<number>();
  const claim = (numbers: unknown, valid: (length: number) => boolean): number[] => {
    if (!Array.isArray(numbers) || !valid(numbers.length)) throw new Error('AI returned the wrong number of memories');
    for (const n of numbers as unknown[]) {
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > groupSize || used.has(n)) {
        throw new Error('AI returned an invalid or repeated memory number');
      }
      used.add(n);
    }
    return numbers as number[];
  };

  return {
    merges: merges.map(item => {
      const { sources, content, summary } = (item ?? {}) as Record<string, unknown>;
      if (typeof content !== 'string' || !content.trim() || typeof summary !== 'string' || !summary.trim()) {
        throw new Error('AI returned a merge without content or summary');
      }
      return { sources: claim(sources, n => n >= 2), content, summary };
    }),
    conflicts: conflicts.map(item => {
      const { pair, reason } = (item ?? {}) as Record<string, unknown>;
      return { pair: claim(pair, n => n === 2) as [number, number], reason: typeof reason === 'string' ? reason : '' };
    }),
  };
}

export async function reviewGroup(ai: Ai, group: Memory[]): Promise<Review> {
  const list = group
    .map((m, i) => `[${i + 1}] (recorded ${new Date(m.valid_from ?? m.created_at).toISOString().slice(0, 10)}) ${m.summary}` +
      (m.summary === m.content ? '' : `\n${m.content}`))
    .join('\n\n');

  const prompt = `You maintain an AI assistant's long-term memory. Compare the numbered memories below.

"merges": sets of memories that state the SAME fact in different words. Combine each set into one memory that keeps every name, number, date and detail. The summary must be 1-2 sentences.
"conflicts": pairs that give DIFFERENT values for the same fact, so both cannot be true now (for example two home cities, or two dates for one event). If one memory says a value was changed, moved, replaced or upgraded, the pair is a conflict, not a merge. Give a short reason.

Memories that are merely related, such as two different facts about the same person or system, belong in neither list. Most memories belong in neither. Use each number at most once. Use empty lists when nothing applies.

Memories:
${list}

Reply with JSON only: {"merges":[{"sources":[1,2],"content":"...","summary":"..."}],"conflicts":[{"pair":[3,4],"reason":"..."}]}`;

  const response = (await (ai as any).run(REVIEW_MODEL, {
    messages: [{ role: 'user', content: prompt }],
    response_format: { type: 'json_schema', json_schema: REVIEW_SCHEMA },
    max_tokens: 2048,
    temperature: 0,
  })) as { response?: unknown };
  return parseReview(response?.response, group.length);
}

function toDrafts(review: Review, group: Memory[]): ProposalDraft[] {
  const pick = (numbers: number[]) => numbers.map(n => group[n - 1]!);
  const base = (memories: Memory[]) => ({
    agent_id: memories[0]!.agent_id,
    scope: memories[0]!.scope,
    scope_id: memories[0]!.scope_id,
    sources: memories.map(m => ({ id: m.id, updated_at: m.updated_at })),
  });

  const merges = review.merges.map((merge): ProposalDraft => {
    const originals = pick(merge.sources);
    return {
      ...base(originals),
      kind: 'merge',
      reason: '',
      content: merge.content,
      summary: merge.summary,
      tags: [...new Set(originals.flatMap(m => m.tags))],
      importance: Math.max(...originals.map(m => m.importance)),
      metadata: {
        ...Object.assign({}, ...originals.map(m => m.metadata)),
        consolidated_from: originals.map(m => m.id),
      },
      memory_created_at: Math.min(...originals.map(m => m.created_at)),
    };
  });

  const conflicts = review.conflicts.map((conflict): ProposalDraft => {
    // The dates decide which fact is newer, not the AI
    const [older, newer] = pick(conflict.pair).sort((a, b) =>
      (a.valid_from ?? a.created_at) - (b.valid_from ?? b.created_at) || (a.id < b.id ? -1 : 1)) as [Memory, Memory];
    return {
      ...base([older, newer]),
      kind: 'supersede',
      reason: conflict.reason,
      content: newer.content,
      summary: newer.summary,
      tags: newer.tags,
      importance: newer.importance,
      metadata: {},
      memory_created_at: newer.created_at,
    };
  });
  return [...merges, ...conflicts];
}

/** Greedy clusters of look-alike memories, most similar pairs first, each at most MAX_GROUP. */
export function groupSimilar<T extends { vector: Vector }>(items: T[], threshold: number): T[][] {
  const pairs: [number, number, number][] = [];
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const s = similarity(items[i]!.vector, items[j]!.vector);
      if (s >= threshold) pairs.push([s, i, j]);
    }
  }
  pairs.sort((a, b) => b[0] - a[0]);
  const groupOf = items.map((_, i) => [i]);
  for (const [, i, j] of pairs) {
    const a = groupOf[i]!, b = groupOf[j]!;
    if (a === b || a.length + b.length > MAX_GROUP) continue;
    a.push(...b);
    for (const k of b) groupOf[k] = a;
  }
  return [...new Set(groupOf)].filter(g => g.length > 1).map(g => g.map(i => items[i]!));
}

/** Ask the AI for possible merges and conflicts and save them for review. Never changes memories. */
export async function runConsolidation(
  db: D1Database,
  ai: Ai,
  agentId: string | null,
  triggeredBy: 'agent' | 'manual',
  dryRun = false
): Promise<ConsolidationResult> {
  const result: ConsolidationResult = {
    run_id: ulid(),
    agent_id: agentId,
    memories_reviewed: 0,
    proposals: [],
    groups_processed: 0,
    groups_skipped: 0,
    ai_errors: [],
    status: 'completed',
  };

  if (!dryRun) {
    await db.prepare(
      `INSERT INTO consolidation_runs (id, agent_id, triggered_by, started_at, status)
       VALUES (?, ?, ?, ?, 'running')`
    ).bind(result.run_id, agentId, triggeredBy, Date.now()).run();
  }

  try {
    if (!dryRun) await markStaleProposals(db);
    await embedMissing(db, ai);

    // Only current long_term memories (working_state is replaced, not merged) that are
    // not already waiting for review in another proposal
    const agentFilter = agentId ? ` AND m.agent_id = ?` : '';
    const rows = await db
      .prepare(
        `SELECT m.*, e.vector FROM memories m JOIN memory_embeddings e ON e.memory_id = m.id AND e.model = ?
         WHERE m.memory_class = 'long_term' AND m.superseded_by IS NULL${agentFilter}
           AND m.id NOT IN (
             SELECT json_extract(s.value, '$.id')
             FROM consolidation_proposals p, json_each(p.sources) s
             WHERE p.status = 'pending')
         ORDER BY m.created_at, m.id`
      )
      .bind(EMBED_MODEL, ...(agentId ? [agentId] : []))
      .all<MemoryRow & { vector: string }>();
    result.memories_reviewed = rows.results.length;

    // Never compare across agents or levels: merging could expose a private memory
    const byLevel = new Map<string, (Memory & { vector: Vector })[]>();
    for (const { vector, ...row } of rows.results) {
      const key = JSON.stringify([row.agent_id, row.scope, row.scope_id]);
      const list = byLevel.get(key) ?? [];
      list.push({ ...rowToMemory(row), vector: decodeVector(vector) });
      byLevel.set(key, list);
    }

    const rejected = await rejectedPairs(db);
    for (const memories of byLevel.values()) {
      for (const group of groupSimilar(memories, GROUP_THRESHOLD)) {
        result.groups_processed++;
        try {
          const drafts = toDrafts(await reviewGroup(ai, group), group).filter(d => !rejected.has(draftKey(d.sources)));
          if (!dryRun) await saveProposals(db, result.run_id, drafts);
          result.proposals.push(...drafts);
        } catch (e) {
          result.ai_errors.push(e instanceof Error ? e.message : String(e));
          result.groups_skipped++;
        }
      }
    }

    if (!dryRun) {
      await db.prepare(
        `UPDATE consolidation_runs
         SET status='completed', completed_at=?, memories_before=?, memories_after=?, groups_processed=?, proposals_created=?
         WHERE id=?`
      ).bind(
        Date.now(), result.memories_reviewed, result.memories_reviewed,
        result.groups_processed, result.proposals.length, result.run_id
      ).run();
    }
  } catch (err) {
    result.status = 'failed';
    result.error = err instanceof Error ? err.message : String(err);
    if (!dryRun) {
      await db.prepare(
        `UPDATE consolidation_runs SET status='failed', completed_at=?, error=? WHERE id=?`
      ).bind(Date.now(), result.error, result.run_id).run();
    }
  }
  return result;
}

export const consolidationDetail = (r: ConsolidationResult) => ({
  status: r.status, proposals: r.proposals.length, groups: r.groups_processed, groups_skipped: r.groups_skipped,
});

const draftKey = (sources: { id: string; updated_at: number }[]) =>
  sources.map(s => `${s.id}@${s.updated_at}`).sort().join('|');

/** What a person already turned down, so the same suggestion does not come back until a memory changes. */
async function rejectedPairs(db: D1Database): Promise<Set<string>> {
  const { results } = await db
    .prepare(`SELECT sources FROM consolidation_proposals WHERE status IN ('rejected', 'undone')`)
    .all<{ sources: string }>();
  return new Set(results.map(r => draftKey(JSON.parse(r.sources))));
}
