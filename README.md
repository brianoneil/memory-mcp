# memory-mcp

Long-term memory for AI agents, served over MCP. Runs on one Cloudflare Worker, D1 and Workers AI.

## Connect an agent

### Approve it in the browser (no key up front)

Claude Code and Codex can register themselves and wait for your approval, like Okta:

```sh
claude mcp add --transport http memory https://<worker>/mcp
```

In a session, run `/mcp`, pick `memory`, and choose Authenticate. A page opens: name the agent, paste the admin key once, approve. The issued key appears under **Agent keys** in the dashboard, where you can revoke it; access tokens last an hour and refresh on their own.

Codex: `codex mcp add memory --url https://<worker>/mcp`, then `codex mcp login memory`.

The server also speaks the standard OAuth endpoints (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `/register`, `/authorize`, `/token`), so other MCP clients that support remote OAuth work without extra setup.

### Or paste a key

Create one for it in the dashboard (`/`, sign in with the admin key), then:

```json
{ "mcpServers": { "memory": {
  "type": "http",
  "url": "https://<worker>/mcp",
  "headers": { "Authorization": "Bearer mem_..." }
} } }
```

Put it in a [share group](#share-groups) so it shares memories with your other agents: choose the group when creating the key or on the approval page.

Then paste [AGENTS-snippet.md](AGENTS-snippet.md) into the project's `AGENTS.md`. Claude Code reads that file when the project has no `CLAUDE.md`; if it has one, add a line `@AGENTS.md` to it. **Codex needs this**: it hardly uses memory on the server's own instructions.

An agent key can only act as its own agent. It cannot use the dashboard or approve changes, and it shares memories only with its own group. The admin key (`API_KEY` secret) can do everything; keep it out of agents.

## How it behaves

| Tool | Use |
|---|---|
| `start_session` | Call first, with the `workspace`: where you left off, what always matters, what bears on this task, and what other agents are doing in the project. Returns the `session` to pass to later calls |
| `recall_memories` | Search by meaning and keywords |
| `store_memory` | Save one lasting fact, saying what it is `about`, with the `exchange` it came from. Flags similar memories so outdated ones can be retired |
| `supersede_memory` | Retire an outdated fact but keep it as history |
| `update_working_state` | Save what you are doing now, one slot per `session` |
| `get_memory`, `update_memory`, `delete_memory` | Full content, corrections, removal |
| `consolidate_memories` | Look for duplicates and contradictions. Only ever makes suggestions |
| `recall_feedback` | Report whether a search helped |

### Share groups

Agents in a group see each other's memories. You put agents in groups in the dashboard, one group each. Agents are never asked who may see a memory, because they answer that badly. They say what it is `about`:

| `about` | Who sees it | Stored as `scope` |
|---|---|---|
| `user` | The whole group, in every project | `shared` |
| `project` | The whole group, while in that project | `project` |
| `agent` | Only the agent that wrote it | `agent` |

- **Loaded at session start**: importance 4 and 5, up to eight from each level, so a busy project cannot push out what is known about you.
- **Which project**: `start_session` takes the git remote or the main folder and works out the project, so every clone and worktree of a repository is the same one. It returns a `session` such as `memory-mcp:k3f9ab`. Repositories with the same name but another owner stay apart.
- **No project known**: a `project` fact is kept private, and the reply says how to share it. An agent in no group keeps everything private.
- **Working state** belongs to one session. The same agent is offered it again for 30 days, and others in the project see its summary for 24 hours, as `also_working`. With their own session they can open the full notes through `get_memory`, to take work over.
- **News**: replies to `store_memory` and `recall_memories` carry up to three important facts (4 and 5) that other conversations stored since this one began, as `new_since_you_started`. Each is told once per conversation. This also works between conversations of one agent.
- **Passwords and keys** are refused in a memory's text and cut out of its exchange and of logged searches (`src/secrets.ts`). It knows common formats and labelled values, not every secret
- **Changing shared facts**: anyone in the group can retire an outdated one, which keeps its history. Only the author can rewrite or delete it. Deleting a memory brings back what it had replaced.
- **In the dashboard** you can rename a project or merge two (a merge cannot be split again), move a memory between private, project and group, and restore an outdated one.

The group is the boundary. Projects inside it keep results relevant but are not secret: any agent in the group can name any of its projects. An agent that leaves a group stops seeing its memories, including those it wrote, and they stay with the group.

**Exchange**: the words a memory came from, usually the message that stated it and the one before. Search reads them along with the fact, and `get_memory` returns them. This matters: a one-line fact leaves out details people later ask about, and on the benchmark the right memory is in the top five for 90% of questions with the exchange and 83% without. It also means conversation text is stored, readable by whoever can see the memory, so agents are told to leave secrets out, and those the server recognises are removed. It is optional.

**Importance** (1–5): 4 and 5 load at every session start. In search it only breaks near-ties, so an important but unrelated memory never outranks the right answer.

**Search** scores every memory the agent can see on meaning, keywords, names and dates ("in May 2023"), and pushes down results that repeat a better one. If nothing clears the relevance cutoff, `results` is empty and the closest few are returned as `weak_matches`. Searching never calls an AI service:

- A small transformer (`src/encoder.bin`, run by `src/transformer.wasm`) reads the question inside the worker in a few milliseconds, while D1 looks up keywords. It gives two vectors: one to compare with the memories' EmbeddingGemma vectors, and one to compare with vectors it made for the memories itself. It is English only. See `tools/train-encoder`.
- Each worker instance keeps a copy of the memories an agent can see. Every search asks D1 what changed since that copy, in the same trip as the keyword search, so results are never stale.
- A new memory is saved at once with an approximate vector made from the fact alone, and is searchable immediately. Full vectors, which include the exchange, replace it in the background, or in the daily job if Workers AI is down.

**Consolidation** compares similar pairs with Clef 2, a Workers AI decision model, and uses Llama 3.3 only to write merged text. It never edits memories. Suggestions wait in the dashboard; approving one archives the originals, and it can be undone.

## Metrics

Every operation is recorded in the `events` table (90 days) and summarised in the dashboard and at `GET /api/metrics?days=7`. This includes the text of search queries. Worth watching:

- **Found nothing**, and the list of those searches: gaps in what is stored
- **Weak match opened** rising: the relevance cutoff (`MIN_SCORE` in `src/search.ts`) is too strict
- **Rated helpful** and **Result opened** falling: search is getting worse
- **Awaiting AI vectors** staying above 0: Workers AI trouble
- **Suggestions approved**: whether the AI reviewer can be trusted

The dashboard leads with a live panel. While the tab is visible it holds a WebSocket to a Durable Object (`LiveHub` in `src/hub.ts`), which re-reads the last few minutes, the memory totals and the agent list once a second and pushes the result, so every viewer shares that work instead of each polling on its own. A tick that produces the same numbers as the last one sends nothing. With no viewer connected the hub holds no alarm and does no work. If the socket cannot open it falls back to `GET /api/live?minutes=30` every three seconds.

The key travels base64url-encoded in the WebSocket subprotocol, because a browser cannot set an `Authorization` header on a WebSocket; it stays out of the URL. Everything below the panel covers the selected period, from `GET /api/metrics`, and its charts are per hour for a day and per day beyond that. All of it reads only the `events` table, so watching a dashboard never touches a memory.

Charts are hand-built SVG: no chart library, one file, and the colours are the validated dark-mode steps recorded in `src/dashboard.ts` (`--chart-*` tokens). Every chart has a table view beside it, and `←`/`→` walk the series when a chart has keyboard focus.

## Develop

```sh
npm test                  # real local D1, fake AI
npm run typecheck
npm run eval -- --quick   # search quality with the real models, about 30 seconds
npm run eval -- --tuning  # adds the LoCoMo tuning conversations, two minutes
npm run eval              # adds the held-out ones, four minutes; writes eval/results.json
npx tsx test/e2e.mts https://<worker> <admin key file>   # live check, cleans up after itself
npm run backup            # memories to backups/ (not in git)
```

Run the eval before and after changing anything in `src/search.ts`. LoCoMo conversations 0–4 are for tuning; do not tune against 5–9, or the held-out score stops meaning anything. A few questions decide each percentage point, so do not chase small differences. LoCoMo is CC BY-NC 4.0 and is downloaded, not included.

Deploy with `npx wrangler d1 migrations apply memory-mcp-v2 --remote`, then `npx wrangler deploy`. Migration 0009 puts every existing agent in one group, because until then all of them could read shared memories.

## Tune the instructions

The wording agents get when they connect is `INSTRUCTIONS` in `src/index.ts`. `eval/agent` tests it on real agents: headless Claude Code or Codex, with none of your own settings, talks through scripted conversations against this server and a throwaway local database. Then new conversations ask things that only a good memory can answer.

```sh
npm run eval:agent -- --model haiku --variants shipped,before --reps 4 --show
npm run eval:agent -- --only secret,half-done --show    # a few scenarios, with every memory and verdict
npm run eval:agent -- --model gpt-6-luna --variants shipped,agents-md   # Codex, with and without the AGENTS.md section
node eval/agent/show.mjs "message queue"                # full conversations that mention something
```

1. Add a wording to `variants` in `eval/agent/instructions.ts`, or a conversation that went wrong to `eval/agent/scenarios.ts`: what was said, what to keep, what not to, and a later question.
2. Compare on **Haiku** first. Stronger models do well with almost any wording, so they hide the differences. Then check Sonnet for noise and leaked secrets.
3. Copy the winner into `src/index.ts`. Only then run `--set held`, and do not edit the wording to fix what it shows.

It uses your Claude and Codex logins and counts towards their limits. It stops at 60% of Claude's 5-hour allowance (`--max-usage`); it cannot see Codex's. 64 Haiku runs take about two minutes. Unchanged runs are reused from `eval/.cache`. Differences smaller than the ± are luck.

Held-out scenarios, December 2026 (Haiku 4 runs each, Sonnet 2, Opus 1):

| | Words | Later replies right: Haiku | Sonnet | Opus | Facts kept: Haiku | Sonnet | Opus |
|---|---|---|---|---|---|---|---|
| Before | 91 | 50% ±12 | 88% ±10 | 92% ±12 | 38% ±11 | 97% ±5 | 87% ±17 |
| Before, plus a long skill, since removed | 1,337 | 52% ±12 | 92% ±9 | | 52% ±13 | 100% | |
| Shipped | 134 | 96% ±4 | 100% | 100% | 78% ±8 | 93% ±8 | 93% ±10 |

The same scenarios with the old server wording, with and without the AGENTS.md section (Haiku and Luna 2 runs each, the others 1):

| | Later replies right: without | with | Facts kept: without | with |
|---|---|---|---|---|
| Codex, gpt-6-luna | 27% ±13 | 69% ±16 | 7% ±8 | 70% ±14 |
| Codex, gpt-6.2-sol | 38% ±20 | 77% ±18 | 20% ±17 | 87% ±14 |
| Claude Haiku | 50% ±19 | 96% ±6 | 40% ±17 | 97% ±5 |
| Claude Sonnet | 92% ±12 | 100% | 93% ±11 | 100% |

What mattered, on the tuning scenarios:

- **"However simple the question"**: agents stored preferences, then skipped `start_session` for easy questions and never saw them.
- **"Right away… often said in passing" together with the list of kinds**: Haiku kept 50% of facts with neither, 63% with either one, 92% with both.
- **"Never store secrets, even if asked"**: the old wording let Sonnet store an API key in both runs.
- **In AGENTS.md, "first message only" and "every message"**: pasting the server's wording there made Luna call `start_session` on every message and store almost nothing.
- **"Leave `scope` unset"**: 18 of 40 saves from Codex were refused because it chose `shared` or `project` with a key that may not write them.
- Luna still forgets facts mentioned while it is busy editing code. No wording tried fixed that.
- Tried and dropped: "clear to a stranger", moods and pasted text, "anything you do not store is forgotten". They made no measurable difference.

## Limits

Each search compares the 10,000 most recently updated memories the agent can see; older ones are still found by keyword. Past that scale, move vectors to Vectorize behind `src/search.ts`. The first request to a new worker instance takes about half a second, because the encoder makes the worker 35 MB; the first search there also loads that copy. After restoring D1 to an earlier point in time, redeploy so no instance keeps a newer copy.
