import { ulid } from 'ulid';
import { Vector, embedMemories, memoryText, similarity } from './embed.js';
import { onlyAuthor } from './groups.js';
import { ProposalDraft, markStaleProposals, saveProposals } from './proposals.js';
import { Memory, MemoryRow, rowToMemory } from './types.js';

// Judges each pair. 15x faster than asking a general model, and at least as accurate on our labelled pairs.
const JUDGE_MODEL = '@cf/cloudflare/clef-2';
// Only used to write the text of a merge.
const WRITER_MODEL = '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
const MAX_GROUP = 8;
const MAX_PAIRS = 300;   // most similar first; run again after reviewing to continue
const CONCURRENCY = 8;
const MIN_CONFIDENCE = 0.6;
// Memories less alike than this are never compared. Tuned with `npm run eval`.
export const PAIR_THRESHOLD = 0.55;

export interface ConsolidationResult {
  run_id: string;
  agent_id: string | null;
  memories_reviewed: number;
  proposals: ProposalDraft[];
  pairs_judged: number;
  failures: number;
  ai_errors: string[];
  status: 'completed' | 'failed';
  error?: string;
}

export type Relation = 'duplicate' | 'conflict' | 'related';
export interface Verdict { relation: Relation; confidence: number }

const QUESTION = {
  type: 'choice',
  instructions: 'How do these two memories relate? The older one was recorded first.',
  criteria: {
    duplicate: 'Both state the same fact in different words, and both can be true now',
    conflict: 'They give different values for the same fact, or the newer one says it was changed, moved, replaced or upgraded, so the older one is no longer true',
    related: 'They are different facts, even if they are about the same person or system',
  },
};

export async function judge(ai: Ai, older: string, newer: string): Promise<Verdict> {
  const r = (await (ai as any).run(JUDGE_MODEL, { state: { older, newer }, questions: { relation: QUESTION } })) as any;
  const answer = r?.answers?.relation;
  const relation = answer?.choice;
  const confidence = answer?.probabilities?.[relation];
  if (!Object.hasOwn(QUESTION.criteria, relation ?? '') || typeof confidence !== 'number') {
    throw new Error('Decision model returned an unexpected response');
  }
  return { relation, confidence };
}

/** Combine duplicates into one text. Throws rather than accept anything malformed. */
export async function writeMerge(ai: Ai, memories: Memory[]): Promise<{ content: string; summary: string }> {
  const prompt = `These memories state the same fact in different words. Combine them into one memory that keeps every name, number, date and detail and adds nothing. The summary must be 1-2 sentences.

${memories.map(m => `- ${memoryText(m)}`).join('\n')}

Reply with JSON only: {"content":"...","summary":"..."}`;
  const text = { type: 'string' };
  const r = (await (ai as any).run(WRITER_MODEL, {
    messages: [{ role: 'user', content: prompt }],
    response_format: {
      type: 'json_schema',
      json_schema: { type: 'object', properties: { content: text, summary: text }, required: ['content', 'summary'] },
    },
    max_tokens: 1024,
    temperature: 0,
  })) as { response?: unknown };
  let data = r?.response;
  if (typeof data === 'string') data = JSON.parse(data.match(/\{[\s\S]*\}/)?.[0] ?? 'null');
  const { content, summary } = (data ?? {}) as Record<string, unknown>;
  if (typeof content !== 'string' || !content.trim() || typeof summary !== 'string' || !summary.trim()) {
    throw new Error('AI returned a merge without content or summary');
  }
  return { content, summary };
}

const recordedAt = (m: Memory) => m.valid_from ?? m.created_at;
const byAge = (a: Memory, b: Memory) => recordedAt(a) - recordedAt(b) || (a.id < b.id ? -1 : 1);

function draft(kind: ProposalDraft['kind'], memories: Memory[], rest: Pick<ProposalDraft,
  'reason' | 'content' | 'summary' | 'tags' | 'importance' | 'metadata' | 'memory_created_at'>): ProposalDraft {
  const { agent_id, scope, scope_id, group_id } = memories[0]!;
  return { kind, agent_id, scope, scope_id, group_id, sources: memories.map(m => ({ id: m.id, updated_at: m.updated_at })), ...rest };
}

const conflictDraft = (older: Memory, newer: Memory, confidence: number) => draft('supersede', [older, newer], {
  reason: `The AI is ${Math.round(confidence * 100)}% confident these cannot both be true`,
  content: newer.content, summary: newer.summary, tags: newer.tags, importance: newer.importance,
  metadata: {}, memory_created_at: newer.created_at,
});

const mergeDraft = (originals: Memory[], text: { content: string; summary: string }) => draft('merge', originals, {
  reason: '',
  ...text,
  tags: [...new Set(originals.flatMap(m => m.tags))],
  importance: Math.max(...originals.map(m => m.importance)),
  metadata: { ...Object.assign({}, ...originals.map(m => m.metadata)), consolidated_from: originals.map(m => m.id) },
  memory_created_at: Math.min(...originals.map(m => m.created_at)),
});

type WithVector = Memory & { vector: Vector };

/** Pairs worth asking about, most alike first. */
export function similarPairs(items: WithVector[], threshold: number): [WithVector, WithVector][] {
  const pairs: { s: number; pair: [WithVector, WithVector] }[] = [];
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const s = similarity(items[i]!.vector, items[j]!.vector);
      if (s >= threshold) pairs.push({ s, pair: [items[i]!, items[j]!].sort(byAge) as [WithVector, WithVector] });
    }
  }
  return pairs.sort((a, b) => b.s - a.s).map(p => p.pair);
}

async function pool<T, R>(items: T[], fn: (item: T) => Promise<R>): Promise<PromiseSettledResult<R>[]> {
  const out = new Array<PromiseSettledResult<R>>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = (await Promise.allSettled([fn(items[i]!)]))[0]!;
    }
  }));
  return out;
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
    pairs_judged: 0,
    failures: 0,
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

    // Only current long_term memories (working_state is replaced, not merged) that are
    // not already waiting for review in another proposal
    const agentFilter = agentId
      ? ` AND (m.agent_id = ? OR (m.scope IN ('shared', 'project') AND m.group_id = (SELECT group_id FROM group_members WHERE agent_id = ?)))` : '';
    const rows = await db
      .prepare(
        `SELECT m.* FROM memories m
         WHERE m.memory_class = 'long_term' AND m.superseded_by IS NULL${agentFilter}
           AND m.id NOT IN (
             SELECT json_extract(s.value, '$.id')
             FROM consolidation_proposals p, json_each(p.sources) s
             WHERE p.status = 'pending')
         ORDER BY m.created_at, m.id`
      )
      .bind(...(agentId ? [agentId, agentId] : []))
      .all<MemoryRow>();
    result.memories_reviewed = rows.results.length;

    // Stored vectors include the exchange, so compare vectors of the facts alone
    const facts = rows.results.map(rowToMemory);
    const vectors = await embedMemories(ai, facts.map(memoryText));
    // Never compare across levels, or private memories of different agents: merging could expose one
    const byLevel = new Map<string, WithVector[]>();
    for (const [i, row] of facts.entries()) {
      const key = JSON.stringify([onlyAuthor(row.scope) ? row.agent_id : row.group_id, row.scope, row.scope_id]);
      const list = byLevel.get(key) ?? [];
      list.push({ ...row, vector: vectors[i]! });
      byLevel.set(key, list);
    }
    const rejected = await rejectedPairs(db);
    const pairs = [...byLevel.values()]
      .flatMap(level => similarPairs(level, PAIR_THRESHOLD))
      .filter(pair => !rejected.has(draftKey(pair)))
      .slice(0, MAX_PAIRS);

    const fail = (reason: unknown) => {
      result.failures++;
      result.ai_errors.push(reason instanceof Error ? reason.message : String(reason));
    };
    const verdicts = await pool(pairs, ([older, newer]) => judge(ai, memoryText(older), memoryText(newer)));
    result.pairs_judged = pairs.length;

    // Each memory goes into at most one suggestion, surest verdicts first
    const sure: { pair: [Memory, Memory]; verdict: Verdict }[] = [];
    verdicts.forEach((v, i) => {
      if (v.status === 'rejected') fail(v.reason);
      else if (v.value.relation !== 'related' && v.value.confidence >= MIN_CONFIDENCE) sure.push({ pair: pairs[i]!, verdict: v.value });
    });
    sure.sort((a, b) => b.verdict.confidence - a.verdict.confidence);
    const groupOf = new Map<string, Memory[]>();
    const inConflict = new Set<string>();
    const drafts: ProposalDraft[] = [];
    for (const { pair: [older, newer], verdict } of sure) {
      const [a, b] = [groupOf.get(older.id), groupOf.get(newer.id)];
      if (inConflict.has(older.id) || inConflict.has(newer.id)) continue;
      if (verdict.relation === 'conflict') {
        if (a || b) continue;
        inConflict.add(older.id).add(newer.id);
        drafts.push(conflictDraft(older, newer, verdict.confidence));
      } else if (!a || a !== b) {
        const merged = [...(a ?? [older]), ...(b ?? [newer])];
        if (merged.length <= MAX_GROUP) for (const m of merged) groupOf.set(m.id, merged);
      }
    }

    const groups = [...new Set(groupOf.values())].map(g => g.sort(byAge)).filter(g => !rejected.has(draftKey(g)));
    for (const merge of await pool(groups, async g => mergeDraft(g, await writeMerge(ai, g)))) {
      if (merge.status === 'fulfilled') drafts.push(merge.value);
      else fail(merge.reason);
    }
    if (!dryRun) await saveProposals(db, result.run_id, drafts);
    result.proposals = drafts;

    if (!dryRun) {
      await db.prepare(
        `UPDATE consolidation_runs
         SET status='completed', completed_at=?, memories_before=?, memories_after=?, groups_processed=?, proposals_created=?
         WHERE id=?`
      ).bind(
        Date.now(), result.memories_reviewed, result.memories_reviewed,
        result.pairs_judged, result.proposals.length, result.run_id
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
  status: r.status, proposals: r.proposals.length, pairs: r.pairs_judged, failures: r.failures,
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
