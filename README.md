# memory-mcp

Long-term memory for AI agents, served over MCP. Runs on one Cloudflare Worker, D1 and Workers AI.

## Connect an agent

Create a key for it in the dashboard (`/`, sign in with the admin key), then:

```json
{ "mcpServers": { "memory": {
  "type": "http",
  "url": "https://<worker>/mcp",
  "headers": { "Authorization": "Bearer mem_..." }
} } }
```

An agent key can only act as its own agent. It cannot use the dashboard, approve changes, or write shared and project memories unless you allow that when creating it. The admin key (`API_KEY` secret) can do everything; keep it out of agents.

## How it behaves

| Tool | Use |
|---|---|
| `start_session` | Call first: where you left off, what always matters, what bears on this task |
| `recall_memories` | Search by meaning and keywords |
| `store_memory` | Save one lasting fact. Flags similar memories so outdated ones can be retired |
| `supersede_memory` | Retire an outdated fact but keep it as history |
| `update_working_state` | Save what you are doing now, one slot per `session_id` |
| `get_memory`, `update_memory`, `delete_memory` | Full content, corrections, removal |
| `consolidate_memories` | Look for duplicates and contradictions. Only ever makes suggestions |
| `recall_feedback` | Report whether a search helped |

**Visibility** (`scope`): `agent` (default, only the author), `session` (only that conversation), `project` (every agent that passes the same `project`), `shared` (everyone). Only the author can change a memory. Project names are not secret: any agent can pass any project name.

**Importance** (1–5): 4 and 5 load at every session start. In search it only breaks near-ties, so an important but unrelated memory never outranks the right answer.

**Search**: vectors plus BM25 keywords. If nothing clears the relevance cutoff, `results` is empty and the closest few are returned as `weak_matches`. Searching never calls an AI service:

- The query is turned into a vector inside the worker by a small model (`src/encoder.bin`) trained to copy EmbeddingGemma. It is English only, and a little less accurate than the real model; see `eval/results.json`.
- Each worker instance keeps a copy of the memories an agent can see. Every search asks D1 what changed since that copy, in the same trip as the keyword search, so results are never stale.
- A new memory is saved at once with an approximate vector and is searchable immediately. EmbeddingGemma replaces that vector in the background, or in the daily job if Workers AI is down.


**Consolidation** compares similar pairs with Clef 2, a Workers AI decision model, and uses Llama 3.3 only to write merged text. It never edits memories. Suggestions wait in the dashboard; approving one archives the originals, and it can be undone.

## Metrics

Every operation is recorded in the `events` table (90 days) and summarised in the dashboard and at `GET /api/metrics?days=7`. This includes the text of search queries. Worth watching:

- **Found nothing**, and the list of those searches: gaps in what is stored
- **Weak match opened** rising: the relevance cutoff (`MIN_SCORE` in `src/search.ts`) is too strict
- **Rated helpful** and **Result opened** falling: search is getting worse
- **Awaiting AI vectors** staying above 0: Workers AI trouble
- **Suggestions approved**: whether the AI reviewer can be trusted

## Develop

```sh
npm test                  # real local D1, fake AI
npm run typecheck
npm run eval -- --quick   # search quality with the real models, about 30 seconds
npm run eval              # adds the LoCoMo benchmark, several minutes; writes eval/results.json
npx tsx test/e2e.mts https://<worker> <admin key file>   # live check, cleans up after itself
npm run backup            # memories to backups/ (not in git)
```

Run the eval before and after changing anything in `src/search.ts`. LoCoMo conversations 0–1 are for tuning; do not tune against 2–9, or the held-out score stops meaning anything. LoCoMo is CC BY-NC 4.0 and is downloaded, not included.

Deploy with `npx wrangler d1 migrations apply memory-mcp-v2 --remote`, then `npx wrangler deploy`.

## Limits

Each search compares the 10,000 most recently updated memories the agent can see; older ones are still found by keyword. Past that scale, move vectors to Vectorize behind `src/search.ts`. The first search on a new worker instance is slower because it loads that copy. After restoring D1 to an earlier point in time, redeploy so no instance keeps a newer copy.
