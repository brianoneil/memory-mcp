import { ulid } from 'ulid';
import { Memory, MemoryRow, rowToMemory } from './types.js';
import { ProposalDraft, markStaleProposals, saveProposals } from './proposals.js';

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

interface AiMerge {
  sources: number[]; // 1-based positions in the input group
  content: string;
  summary: string;
}

/** Reject the whole group if anything is malformed, rather than guessing what the model meant. */
export function parseMerges(text: string, groupSize: number): AiMerge[] {
  const jsonMatch = text.match(/\[[\s\S]*\]/);
  if (!jsonMatch) throw new Error('AI returned no JSON array');
  const parsed = JSON.parse(jsonMatch[0]) as unknown[];

  const used = new Set<number>();
  return parsed.map(item => {
    const { sources, content, summary } = (item ?? {}) as Record<string, unknown>;
    if (typeof content !== 'string' || !content.trim() || typeof summary !== 'string' || !summary.trim()) {
      throw new Error('AI returned a merge without content or summary');
    }
    if (!Array.isArray(sources) || sources.length < 2) {
      throw new Error('AI returned a merge with fewer than two sources');
    }
    for (const n of sources as unknown[]) {
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > groupSize || used.has(n)) {
        throw new Error('AI returned an invalid or repeated source number');
      }
      used.add(n);
    }
    return { sources: sources as number[], content, summary };
  });
}

function toDraft(merge: AiMerge, group: Memory[]): ProposalDraft {
  const originals = merge.sources.map(n => group[n - 1]!);
  return {
    agent_id: originals[0]!.agent_id,
    sources: originals.map(m => ({ id: m.id, updated_at: m.updated_at })),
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
}

async function callAI(ai: Ai, memories: Memory[]): Promise<AiMerge[]> {
  const memoriesText = memories
    .map((m, i) =>
      `[${i + 1}] Summary: ${m.summary}\nContent: ${m.content}\nTags: ${m.tags.join(', ')}\nImportance: ${m.importance}`
    )
    .join('\n\n---\n\n');

  const prompt = `You are a memory consolidation assistant. Review these ${memories.length} memories and find any that say the same thing about the same subject.

Rules:
- Only merge memories that are redundant. Leave different topics alone.
- Do NOT merge memories that contradict each other
- Keep every distinct fact, name, number and date from the originals
- Summary must be 1-2 sentences
- "sources" lists the input numbers being merged (at least 2). Use each number at most once.
- Do not mention memories that need no merge. If nothing should be merged, return []
- Return ONLY valid JSON, no other text

Input memories:
${memoriesText}

Return exactly this format:
[{"sources":[1,3],"content":"...","summary":"..."}]`;

  try {
    const response = await (ai as any).run('@cf/meta/llama-3.3-70b-instruct-fp8-fast', {
      messages: [{ role: 'user', content: prompt }],
      max_tokens: 2048,
      stream: false,
    }) as unknown;

    // Cloudflare Workers AI can return various shapes; extract text robustly
    let text = '';
    if (typeof response === 'string') {
      text = response;
    } else if (response && typeof response === 'object') {
      const r = response as Record<string, unknown>;
      const raw = r['response'] ?? (r['result'] as Record<string,unknown> | undefined)?.['response'] ?? '';
      text = typeof raw === 'string' ? raw : JSON.stringify(raw);
    }
    return parseMerges(text, memories.length);
  } catch (e) {
    throw new Error(`Workers AI error: ${e instanceof Error ? e.message : String(e)}`);
  }
}

function chunkMemories(memories: Memory[], chunkSize: number): Memory[][] {
  // Sort by tags alphabetically so topically related memories cluster
  const sorted = [...memories].sort((a, b) =>
    a.tags.join(',').localeCompare(b.tags.join(','))
  );
  const chunks: Memory[][] = [];
  for (let i = 0; i < sorted.length; i += chunkSize) {
    chunks.push(sorted.slice(i, i + chunkSize));
  }
  return chunks;
}

/** Ask the AI for possible merges and save them for review. Never changes memories. */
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

    // Only long_term memories (working_state is replaced, not merged) that are
    // not already waiting for review in another proposal
    const agentFilter = agentId ? ` AND agent_id = ?` : '';
    const rows = await db
      .prepare(
        `SELECT * FROM memories
         WHERE memory_class = 'long_term'${agentFilter}
           AND id NOT IN (
             SELECT json_extract(s.value, '$.id')
             FROM consolidation_proposals p, json_each(p.sources) s
             WHERE p.status = 'pending')
         ORDER BY importance DESC, updated_at DESC`
      )
      .bind(...(agentId ? [agentId] : []))
      .all<MemoryRow>();

    const byAgent = new Map<string, Memory[]>();
    for (const m of rows.results.map(rowToMemory)) {
      byAgent.set(m.agent_id, [...(byAgent.get(m.agent_id) ?? []), m]);
    }
    result.memories_reviewed = rows.results.length;

    for (const memories of byAgent.values()) {
      for (const group of chunkMemories(memories, 8)) {
        if (group.length < 2) continue;
        result.groups_processed++;
        try {
          const drafts = (await callAI(ai, group)).map(m => toDraft(m, group));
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
