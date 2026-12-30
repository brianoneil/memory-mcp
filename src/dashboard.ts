export function getDashboardHTML(): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Memory MCP</title>
<script defer src="https://cdn.jsdelivr.net/npm/alpinejs@3.17.6/dist/cdn.min.js" integrity="sha384-xIMl+lkjsDN8G/RIDBscY4bn6EwDgUiYfxXAt02gtaARqjJCvekwd9j1fMnY6n5x" crossorigin="anonymous"></script>
<style>
:root {
  --bg: #0f1117;
  --surface: #1a1d27;
  --surface2: #22253a;
  --border: #2e3149;
  --text: #e2e4f0;
  --muted: #8b8fa8;
  --accent: #6c8eff;
  --accent-hover: #8aa3ff;
  --danger: #ff6b6b;
  --success: #52d68a;
  --imp1: #8b8fa8;
  --imp2: #52b0d6;
  --imp3: #f0c040;
  --imp4: #f07840;
  --imp5: #ff4d4d;
  --radius: 8px;
  --font: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}
*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
body { font-family: var(--font); background: var(--bg); color: var(--text); min-height: 100vh; }
a { color: var(--accent); }

/* Login */
.login-wrap { display: flex; align-items: center; justify-content: center; min-height: 100vh; }
.login-card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 2rem; width: 100%; max-width: 400px; }
.login-card h1 { font-size: 1.4rem; margin-bottom: .25rem; }
.login-card p { color: var(--muted); font-size: .875rem; margin-bottom: 1.5rem; }
.field { margin-bottom: 1rem; }
label { display: block; font-size: .8rem; color: var(--muted); margin-bottom: .35rem; }
input[type=text], input[type=password] {
  width: 100%; padding: .6rem .75rem; background: var(--bg); border: 1px solid var(--border);
  border-radius: var(--radius); color: var(--text); font-size: .9rem;
}
input:focus { outline: 2px solid var(--accent); outline-offset: 1px; border-color: transparent; }

/* Layout */
.app { display: grid; grid-template-columns: 260px 1fr; min-height: 100vh; }
.sidebar { background: var(--surface); border-right: 1px solid var(--border); padding: 1.25rem; }
.main { padding: 1.5rem; overflow-y: auto; }

/* Header */
.app-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 1.5rem; }
.app-header h1 { font-size: 1.1rem; font-weight: 600; }

/* Stats strip */
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: .75rem; margin-bottom: 1.5rem; }
.stat-card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: .875rem 1rem; }
.stat-card .val { font-size: 1.6rem; font-weight: 700; line-height: 1; }
.stat-card .lbl { font-size: .72rem; color: var(--muted); margin-top: .3rem; }

/* Importance bar */
.imp-bars { display: flex; flex-direction: column; gap: .3rem; margin-top: .75rem; }
.imp-row { display: flex; align-items: center; gap: .5rem; font-size: .75rem; }
.imp-row .bar-bg { flex: 1; height: 6px; background: var(--border); border-radius: 3px; }
.imp-row .bar-fill { height: 100%; border-radius: 3px; transition: width .3s; }

/* Agent list */
.section-title { font-size: .72rem; color: var(--muted); letter-spacing: .08em; text-transform: uppercase; margin-bottom: .75rem; margin-top: 1.25rem; }
.agent-item { display: flex; align-items: center; justify-content: space-between; padding: .5rem .65rem; border-radius: 6px; cursor: pointer; font-size: .875rem; margin-bottom: 2px; transition: background .1s; }
.agent-item:hover { background: var(--surface2); }
.agent-item.active { background: var(--surface2); color: var(--accent); }
.badge { background: var(--surface2); color: var(--muted); font-size: .7rem; padding: .15rem .45rem; border-radius: 10px; }
.agent-item.active .badge { background: var(--accent); color: #fff; }

/* Search + toolbar */
.toolbar { display: flex; gap: .75rem; margin-bottom: 1rem; align-items: center; }
.search-wrap { flex: 1; position: relative; }
.search-wrap input { padding-left: 2.2rem; width: 100%; }
.search-icon { position: absolute; left: .65rem; top: 50%; transform: translateY(-50%); color: var(--muted); font-size: .9rem; pointer-events: none; }

/* Buttons */
.btn { display: inline-flex; align-items: center; gap: .4rem; padding: .5rem 1rem; border: none; border-radius: var(--radius); cursor: pointer; font-size: .875rem; font-weight: 500; transition: background .15s; white-space: nowrap; }
.btn-primary { background: var(--accent); color: #fff; }
.btn-primary:hover { background: var(--accent-hover); }
.btn-ghost { background: var(--surface2); color: var(--text); border: 1px solid var(--border); }
.btn-ghost:hover { background: var(--border); }
.btn-danger { background: transparent; color: var(--danger); border: 1px solid var(--danger); }
.btn-danger:hover { background: var(--danger); color: #fff; }
.btn:disabled { opacity: .5; cursor: not-allowed; }
.btn-sm { padding: .3rem .6rem; font-size: .78rem; }

/* Memory grid */
.memory-grid { display: grid; gap: .75rem; }
.mem-card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 1rem; cursor: pointer; transition: border-color .15s; }
.mem-card:hover { border-color: var(--accent); }
.mem-card.expanded { border-color: var(--accent); }
.mem-header { display: flex; align-items: flex-start; gap: .75rem; }
.imp-dot { width: 10px; height: 10px; border-radius: 50%; flex-shrink: 0; margin-top: .35rem; }
.mem-summary { font-size: .9rem; line-height: 1.45; flex: 1; }
.mem-meta { display: flex; align-items: center; gap: .75rem; margin-top: .6rem; flex-wrap: wrap; }
.tag { background: var(--surface2); color: var(--muted); font-size: .7rem; padding: .15rem .5rem; border-radius: 10px; }
.mem-age { font-size: .7rem; color: var(--muted); }
.agent-label { font-size: .7rem; color: var(--accent); opacity: .7; }
.class-badge { font-size: .65rem; padding: .15rem .45rem; border-radius: 10px; font-weight: 600; letter-spacing: .03em; }
.class-lt { background: #1a2d4a; color: #52b0d6; }
.class-ws { background: #2d2a1a; color: #f0c040; }
.mem-detail { margin-top: .875rem; padding-top: .875rem; border-top: 1px solid var(--border); }
.mem-content { font-size: .85rem; color: var(--muted); line-height: 1.6; white-space: pre-wrap; margin-bottom: .75rem; }
.mem-actions { display: flex; gap: .5rem; }

/* Consolidation panel */
.consol-panel { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); padding: 1.25rem; margin-bottom: 1.5rem; }
.consol-panel h3 { font-size: .9rem; margin-bottom: .5rem; }
.consol-panel p { font-size: .8rem; color: var(--muted); margin-bottom: .875rem; line-height: 1.5; }
.consol-result { margin-top: .875rem; padding: .75rem 1rem; background: var(--surface2); border-radius: 6px; font-size: .82rem; }
.consol-result.success { border-left: 3px solid var(--success); }
.consol-result.fail { border-left: 3px solid var(--danger); }

/* Metrics */
.metric-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: .75rem; margin-bottom: 1rem; }
.metric { background: var(--surface2); border-radius: 6px; padding: .75rem; }
.metric-val { font-size: 1.25rem; font-weight: 600; font-variant-numeric: tabular-nums; }
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: .8rem; font-variant-numeric: tabular-nums; }
th, td { text-align: right; padding: .35rem .5rem; border-bottom: 1px solid var(--border); white-space: nowrap; }
th { color: var(--muted); font-weight: 500; }
th:first-child, td:first-child { text-align: left; }
select { background: var(--surface2); color: var(--text); border: 1px solid var(--border); border-radius: var(--radius); padding: .35rem .6rem; }
.level { background: var(--surface2); color: var(--text); }
.outdated { background: #3a2020; color: #f08a8a; }

/* History */
.history-row { display: flex; align-items: center; gap: 1rem; padding: .5rem 0; border-bottom: 1px solid var(--border); font-size: .8rem; }
.status-dot { width: 8px; height: 8px; border-radius: 50%; }
.dot-ok { background: var(--success); }
.dot-fail { background: var(--danger); }
.dot-run { background: var(--imp3); }

/* Empty */
.empty { text-align: center; padding: 3rem 1rem; color: var(--muted); }
.empty p { margin-top: .5rem; font-size: .875rem; }

/* Spinner */
.spin { display: inline-block; width: 14px; height: 14px; border: 2px solid currentColor; border-top-color: transparent; border-radius: 50%; animation: spin .6s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }

.logout-btn { background: none; border: none; color: var(--muted); font-size: .8rem; cursor: pointer; padding: .25rem .5rem; border-radius: 4px; }
.logout-btn:hover { color: var(--text); }
</style>
</head>
<body x-data="app()" x-init="init()">

<!-- Login -->
<div class="login-wrap" x-show="!authed" x-cloak>
  <div class="login-card">
    <h1>Memory MCP</h1>
    <p>Enter your API key to access the dashboard.</p>
    <div class="field">
      <label>API Key</label>
      <input type="password" x-model="apiKey" @keydown.enter="login()" placeholder="Bearer token…" autocomplete="off">
    </div>
    <button class="btn btn-primary" style="width:100%" @click="login()" :disabled="!apiKey">
      <span x-show="!loggingIn">Sign in</span>
      <span class="spin" x-show="loggingIn"></span>
    </button>
    <p x-show="loginError" style="color:var(--danger);font-size:.8rem;margin-top:.75rem" x-text="loginError"></p>
  </div>
</div>

<!-- App -->
<div class="app" x-show="authed" x-cloak>
  <!-- Sidebar -->
  <aside class="sidebar">
    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:1.25rem">
      <strong style="font-size:.95rem">Memory MCP</strong>
      <button class="logout-btn" @click="logout()">Sign out</button>
    </div>

    <!-- Stats summary -->
    <div class="stat-card" style="margin-bottom:.75rem">
      <div class="val" x-text="stats.total_memories ?? '—'"></div>
      <div class="lbl">Total memories</div>
    </div>

    <!-- Importance bars -->
    <div class="imp-bars" x-show="(stats.by_importance ?? []).length">
      <template x-for="row in (stats.by_importance ?? [])" :key="row.importance">
        <div class="imp-row">
          <div :style="\`color:var(--imp\${row.importance})\`" style="width:14px;text-align:center;font-size:.7rem;font-weight:700" x-text="row.importance"></div>
          <div class="bar-bg">
            <div class="bar-fill" :style="\`width:\${Math.round(row.count / stats.total_memories * 100)}%;background:var(--imp\${row.importance})\`"></div>
          </div>
          <div style="color:var(--muted);width:28px;text-align:right" x-text="row.count"></div>
        </div>
      </template>
    </div>

    <!-- Agents -->
    <div class="section-title" style="margin-top:1.25rem">Agents</div>
    <div
      class="agent-item"
      :class="{ active: selectedAgent === null }"
      @click="selectAgent(null)">
      <span>All agents</span>
      <span class="badge" x-text="stats.total_memories ?? 0"></span>
    </div>
    <template x-for="a in agents" :key="a.agent_id">
      <div
        class="agent-item"
        :class="{ active: selectedAgent === a.agent_id }"
        @click="selectAgent(a.agent_id)"
        :title="a.agent_id">
        <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:140px" x-text="a.agent_id"></span>
        <span class="badge" :title="a.working_state_count + ' working'" x-text="a.count"></span>
      </div>
    </template>
  </aside>

  <!-- Main -->
  <main class="main">
    <div class="app-header">
      <h1 x-text="selectedAgent ? selectedAgent : 'All memories'"></h1>
    </div>

    <!-- Consolidation panel -->
    <div class="consol-panel">
      <h3>Memory Consolidation</h3>
      <p>Uses Workers AI to find duplicate and contradictory memories. Nothing changes until you approve a suggestion, and approved changes can be undone.</p>
      <div style="display:flex;gap:.75rem;flex-wrap:wrap">
        <button class="btn btn-primary" @click="consolidate()" :disabled="consolidating">
          <span x-show="!consolidating">Check for duplicates and conflicts</span>
          <span x-show="consolidating"><span class="spin"></span> Running…</span>
        </button>
      </div>
      <div class="consol-result success" x-show="consolResult && consolResult.status === 'completed'" x-cloak>
        <span x-text="\`Reviewed \${consolResult?.memories_reviewed} memories · \${consolResult?.proposals?.length} suggestion(s) · \${consolResult?.failures} failed\`"></span>
        <div x-show="(consolResult?.ai_errors ?? []).length > 0" style="color:var(--danger);margin-top:.4rem;font-size:.78rem">
          AI errors: <span x-text="(consolResult?.ai_errors ?? []).join('; ')"></span>
        </div>
      </div>
      <div class="consol-result fail" x-show="consolResult && consolResult.status === 'failed'" x-cloak>
        Error: <span x-text="consolResult?.error"></span>
      </div>
    </div>

    <!-- Metrics -->
    <div class="consol-panel" x-show="metrics" x-cloak>
      <div style="display:flex;align-items:center;gap:.75rem;margin-bottom:.875rem">
        <h3 style="margin:0;flex:1">How memory is performing</h3>
        <select aria-label="Period" x-model.number="days" @change="loadMetrics()" style="width:auto">
          <option value="1">Last 24 hours</option><option value="7">Last 7 days</option><option value="30">Last 30 days</option><option value="90">Last 90 days</option>
        </select>
      </div>
      <div class="metric-grid">
        <template x-for="t in tiles()" :key="t.label">
          <div class="metric" :title="t.help">
            <div class="metric-val" x-text="t.value"></div>
            <div class="mem-age" x-text="t.label"></div>
          </div>
        </template>
      </div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Operation</th><th>Count</th><th>Errors</th><th>Typical ms</th><th>Slowest 5% ms</th></tr></thead>
          <tbody>
            <template x-for="o in metrics?.operations ?? []" :key="o.op">
              <tr><td x-text="o.op"></td><td x-text="o.count"></td><td x-text="pct(o.error_rate)"></td><td x-text="o.p50_ms"></td><td x-text="o.p95_ms"></td></tr>
            </template>
          </tbody>
        </table>
      </div>
      <div x-show="metrics?.recall?.recent_empty?.length" style="margin-top:.875rem">
        <div class="mem-age">Recent searches that found nothing</div>
        <template x-for="q in metrics?.recall?.recent_empty ?? []" :key="q.ts + q.query">
          <div style="font-size:.82rem;margin-top:.25rem"><span x-text="q.query"></span> <span class="mem-age" x-text="q.agent_id + ' · ' + relTime(q.ts)"></span></div>
        </template>
      </div>
    </div>

    <!-- Agent keys -->
    <details class="consol-panel">
      <summary style="cursor:pointer;font-size:.9rem;font-weight:600">Agent keys</summary>
      <p style="margin-top:.75rem">Give each agent its own key. It can only read and change what that agent is allowed to, and cannot use this dashboard. Agents that approve themselves in the browser (Claude Code: <code>/mcp</code> → Authenticate) appear here too.</p>
      <form style="display:flex;gap:.75rem;flex-wrap:wrap;align-items:center" @submit.prevent="createKey()">
        <input type="text" aria-label="Agent ID" x-model="newKeyAgent" placeholder="Agent ID" required style="width:auto;flex:1;min-width:140px">
        <label style="font-size:.82rem;display:flex;gap:.4rem;align-items:center"><input type="checkbox" x-model="newKeyShare" style="width:auto"> Can write shared and project memories</label>
        <button class="btn btn-primary btn-sm">Create key</button>
      </form>
      <div class="consol-result success" x-show="createdKey" x-cloak>
        Copy this now, it is not shown again:<br><code style="word-break:break-all" x-text="createdKey"></code>
      </div>
      <template x-for="k in keys" :key="k.id">
        <div class="history-row">
          <div style="flex:1"><span x-text="k.agent_id"></span>
            <span class="tag" style="margin-left:.4rem" x-show="k.kind === 'oauth'" x-text="k.client_name || 'OAuth app'"></span>
            <span class="mem-age" x-text="(k.can_share ? 'can share · ' : '') + (k.revoked_at ? 'revoked ' + relTime(k.revoked_at) : 'created ' + relTime(k.created_at))"></span></div>
          <button class="btn btn-danger btn-sm" x-show="!k.revoked_at" @click="revokeKey(k)">Revoke</button>
        </div>
      </template>
    </details>

    <!-- Proposals -->
    <div class="consol-result fail" style="margin-bottom:1rem" x-show="proposalError" x-text="proposalError" x-cloak></div>
    <template x-for="p in proposals" :key="p.id">
      <div class="consol-panel">
        <h3 x-text="proposalTitle(p)"></h3>
        <p x-show="p.reason" x-text="p.reason"></p>
        <template x-for="o in p.originals" :key="o.id">
          <div class="consol-result">
            <span class="mem-age" x-show="p.kind === 'supersede'" x-text="o.id === p.sources[0].id ? 'Older: will stop being recalled' : 'Newer: stays'"></span>
            <strong style="display:block" x-text="o.summary"></strong>
            <div class="mem-content" style="margin:.35rem 0 0" x-show="o.content !== o.summary" x-text="o.content"></div>
          </div>
        </template>
        <div class="consol-result success" x-show="p.kind === 'merge'">
          <span class="mem-age">Merged version</span><br>
          <strong x-text="p.summary"></strong>
          <div class="mem-content" style="margin:.35rem 0 0" x-show="p.content !== p.summary" x-text="p.content"></div>
        </div>
        <div class="mem-actions" style="margin-top:.875rem" x-show="p.status === 'pending'">
          <button class="btn btn-primary btn-sm" :disabled="resolving" @click="resolveProposal(p.id, 'apply')" x-text="p.kind === 'merge' ? 'Approve merge' : 'Retire older memory'"></button>
          <button class="btn btn-ghost btn-sm" :disabled="resolving" @click="resolveProposal(p.id, 'reject')" x-text="p.kind === 'merge' ? 'Keep originals' : 'Keep both'"></button>
        </div>
        <div class="mem-actions" style="margin-top:.875rem" x-show="p.status === 'applied'">
          <button class="btn btn-ghost btn-sm" :disabled="resolving" @click="resolveProposal(p.id, 'undo')">Undo</button>
        </div>
      </div>
    </template>
    <button class="btn btn-ghost btn-sm" style="margin-bottom:1.5rem" @click="toggleApplied()" x-text="showApplied ? 'Hide approved changes' : 'Show approved changes'"></button>

    <!-- Toolbar -->
    <div class="toolbar">
      <div class="search-wrap">
        <span class="search-icon">⌕</span>
        <input type="text" x-model="searchQuery" @input.debounce.400ms="loadMemories()" placeholder="Search memories…">
      </div>
      <button class="btn btn-ghost btn-sm" @click="loadMemories()">
        <span x-show="!loadingMem">Refresh</span>
        <span x-show="loadingMem" class="spin"></span>
      </button>
    </div>

    <!-- Memory grid -->
    <div class="memory-grid" x-show="memories.length">
      <template x-for="m in memories" :key="m.id">
        <div class="mem-card" :class="{ expanded: expanded === m.id }" @click="toggle(m)">
          <div class="mem-header">
            <div class="imp-dot" :style="\`background:var(--imp\${m.importance})\`"></div>
            <div style="flex:1">
              <div class="mem-summary" x-text="m.summary"></div>
              <div class="mem-meta">
                <span class="class-badge" :class="m.memory_class === 'working_state' ? 'class-ws' : 'class-lt'" x-text="m.memory_class === 'working_state' ? 'working' : 'long-term'"></span>
                <span class="class-badge level" x-text="m.scope_id ? m.scope + ': ' + m.scope_id : m.scope"></span>
                <span class="class-badge outdated" x-show="m.superseded_by">outdated</span>
                <template x-for="t in (m.tags ?? [])" :key="t">
                  <span class="tag" x-text="t"></span>
                </template>
                <span class="mem-age" x-text="m.score != null ? 'match ' + m.score : relTime(m.updated_at)"></span>
                <span class="mem-age" x-show="m.memory_class === 'working_state' && m.staleness_days != null" x-text="'· ' + m.staleness_days + 'd stale'"></span>
                <span class="agent-label" x-show="selectedAgent === null" x-text="m.agent_id"></span>
              </div>
            </div>
          </div>

          <!-- Expanded detail -->
          <div class="mem-detail" x-show="expanded === m.id" @click.stop x-cloak>
            <div x-show="!fullMem[m.id]" style="color:var(--muted);font-size:.8rem">Loading…</div>
            <div x-show="fullMem[m.id]">
              <div class="mem-content" x-text="fullMem[m.id]?.content"></div>
              <div class="mem-content" x-show="fullMem[m.id]?.exchange" style="border-left:2px solid var(--border);padding-left:.75rem" x-text="fullMem[m.id]?.exchange"></div>
              <div class="mem-actions">
                <button class="btn btn-ghost btn-sm" @click="copyId(m.id)">Copy ID</button>
                <button class="btn btn-danger btn-sm" @click="deleteMem(m.id)">Delete</button>
              </div>
            </div>
          </div>
        </div>
      </template>
    </div>

    <div class="empty" x-show="!loadingMem && memories.length === 0">
      <div style="font-size:2rem">🧠</div>
      <p>No memories found.</p>
    </div>

    <!-- History -->
    <div style="margin-top:2rem" x-show="history.length">
      <div class="section-title">Consolidation history</div>
      <template x-for="r in history" :key="r.id">
        <div class="history-row">
          <div class="status-dot" :class="r.status==='completed'?'dot-ok':r.status==='running'?'dot-run':'dot-fail'"></div>
          <div style="flex:1">
            <span x-text="r.agent_id ?? 'All agents'"></span>
            <span style="color:var(--muted)"> · </span>
            <span style="color:var(--muted)" x-text="r.triggered_by"></span>
          </div>
          <div x-show="r.status==='completed'" style="color:var(--muted)">
            <span x-text="r.proposals_created == null ? r.memories_before + '→' + r.memories_after : r.proposals_created + ' suggested'"></span>
          </div>
          <div style="color:var(--muted)" x-text="relTime(r.started_at)"></div>
        </div>
      </template>
    </div>
  </main>
</div>

<script>
function app() {
  return {
    apiKey: '',
    authed: false,
    loggingIn: false,
    loginError: '',

    stats: {},
    agents: [],
    memories: [],
    history: [],
    selectedAgent: null,
    searchQuery: '',
    expanded: null,
    fullMem: {},
    loadingMem: false,
    consolidating: false,
    consolResult: null,
    proposals: [],
    showApplied: false,
    resolving: false,
    proposalError: '',
    metrics: null,
    days: 7,
    keys: [],
    newKeyAgent: '',
    newKeyShare: false,
    createdKey: '',

    async init() {
      const saved = sessionStorage.getItem('mcp-key');
      if (saved) { this.apiKey = saved; await this.login(); }
    },

    async login() {
      this.loggingIn = true;
      this.loginError = '';
      try {
        const r = await this.get('/api/stats');
        if (!r.ok) { this.loginError = 'Invalid API key.'; return; }
        sessionStorage.setItem('mcp-key', this.apiKey);
        this.authed = true;
        this.stats = await r.json();
        await Promise.all([this.loadAgents(), this.loadMemories(), this.loadHistory(), this.loadProposals(), this.loadMetrics(), this.loadKeys()]);
      } catch { this.loginError = 'Could not reach server.'; }
      finally { this.loggingIn = false; }
    },

    logout() {
      sessionStorage.removeItem('mcp-key');
      this.authed = false;
      this.apiKey = '';
    },

    async loadAgents() {
      const r = await this.get('/api/agents');
      this.agents = r.ok ? await r.json() : [];
    },

    async loadMemories() {
      this.loadingMem = true;
      const params = new URLSearchParams({ limit: '100' });
      if (this.selectedAgent) params.set('agent_id', this.selectedAgent);
      if (this.searchQuery) params.set('query', this.searchQuery);
      const r = await this.get('/api/memories?' + params);
      this.memories = r.ok ? await r.json() : [];
      this.loadingMem = false;
    },

    async loadHistory() {
      const params = this.selectedAgent ? '?agent_id=' + encodeURIComponent(this.selectedAgent) : '';
      const r = await this.get('/api/consolidation-history' + params);
      this.history = r.ok ? await r.json() : [];
    },

    async loadMetrics() {
      const r = await this.get('/api/metrics?days=' + this.days);
      this.metrics = r.ok ? await r.json() : null;
    },

    pct(n) { return n == null ? '—' : Math.round(n * 1000) / 10 + '%'; },

    tiles() {
      const m = this.metrics;
      if (!m) return [];
      return [
        { label: 'Searches', value: m.recall.searches, help: 'recall_memories calls with a query' },
        { label: 'Found nothing', value: this.pct(m.recall.empty_rate), help: 'Searches with no confident match. Rising means gaps in what is stored, or weak search' },
        { label: 'Result opened', value: this.pct(m.recall.opened_rate), help: 'Searches where the agent then opened a result within 30 minutes. Summaries are often enough, so watch the trend, not the number' },
        { label: 'Weak match opened', value: m.recall.weak_opened, help: 'Times an agent opened a below-cutoff match. If this grows, the relevance cutoff is too strict' },
        { label: 'Rated helpful', value: this.pct(m.recall.helpful_rate), help: 'From ' + m.recall.feedback_count + ' recall_feedback reports' },
        { label: 'Stored', value: m.writes.stored, help: 'New memories' },
        { label: 'Duplicates blocked', value: m.writes.duplicates_blocked, help: 'Identical memories not stored again' },
        { label: 'Facts replaced', value: m.writes.superseded, help: 'Outdated memories retired by agents' },
        { label: 'Never recalled', value: m.memories.not_recalled + ' of ' + m.memories.current, help: 'Current memories no search or session returned in this period' },
        { label: 'Awaiting AI vectors', value: m.memories.awaiting_vectors, help: 'Searchable now with an approximate vector. Should return to 0 within seconds of a save; if not, Workers AI is having trouble' },
        { label: 'Suggestions approved', value: this.pct(m.review.approval_rate), help: 'How often you agree with the AI reviewer' },
      ];
    },

    async loadKeys() {
      const r = await this.get('/api/keys');
      this.keys = r.ok ? await r.json() : [];
    },

    async createKey() {
      const r = await fetch('/api/keys', {
        method: 'POST',
        headers: { ...this.headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ agent_id: this.newKeyAgent, can_share: this.newKeyShare }),
      });
      const data = await r.json();
      this.createdKey = r.ok ? data.key : '';
      if (r.ok) { this.newKeyAgent = ''; this.newKeyShare = false; }
      await this.loadKeys();
    },

    async revokeKey(k) {
      if (!confirm('Revoke this key for ' + k.agent_id + '? The agent will lose access immediately.')) return;
      await fetch('/api/keys/' + k.id, { method: 'DELETE', headers: this.headers() });
      await this.loadKeys();
    },

    proposalTitle(p) {
      const done = p.status === 'applied';
      if (p.kind === 'supersede') return (done ? 'Retired outdated memory · ' : 'Possible contradiction · ') + p.agent_id;
      return (done ? 'Merged ' : 'Suggested merge of ') + p.sources.length + ' memories · ' + p.agent_id;
    },

    async loadProposals() {
      const agent = this.selectedAgent ? '&agent_id=' + encodeURIComponent(this.selectedAgent) : '';
      const statuses = this.showApplied ? ['pending', 'applied'] : ['pending'];
      const lists = await Promise.all(statuses.map(async s => {
        const r = await this.get('/api/proposals?status=' + s + agent);
        return r.ok ? r.json() : [];
      }));
      this.proposals = lists.flat();
    },

    async toggleApplied() {
      this.showApplied = !this.showApplied;
      await this.loadProposals();
    },

    async resolveProposal(id, action) {
      this.resolving = true;
      this.proposalError = '';
      try {
        const r = await fetch('/api/proposals/' + id + '/' + action, { method: 'POST', headers: this.headers() });
        if (!r.ok) this.proposalError = (await r.json()).error;
        await Promise.all([this.loadProposals(), this.loadMemories(), this.loadAgents(), this.loadMetrics()]);
        const sr = await this.get('/api/stats');
        if (sr.ok) this.stats = await sr.json();
      } catch (e) { this.proposalError = String(e); }
      this.resolving = false;
    },

    async selectAgent(id) {
      this.selectedAgent = id;
      this.expanded = null;
      await Promise.all([this.loadMemories(), this.loadHistory(), this.loadProposals()]);
    },

    async toggle(m) {
      if (this.expanded === m.id) { this.expanded = null; return; }
      this.expanded = m.id;
      if (!this.fullMem[m.id]) {
        const r = await this.get('/api/memory/' + m.id);
        if (r.ok) this.fullMem[m.id] = await r.json();
      }
    },

    async deleteMem(id) {
      if (!confirm('Delete this memory?')) return;
      await fetch('/api/memory/' + id, { method: 'DELETE', headers: this.headers() });
      this.memories = this.memories.filter(m => m.id !== id);
      this.expanded = null;
      const sr = await this.get('/api/stats');
      if (sr.ok) this.stats = await sr.json();
    },

    async consolidate() {
      this.consolidating = true;
      this.consolResult = null;
      try {
        const r = await fetch('/api/consolidate', {
          method: 'POST',
          headers: { ...this.headers(), 'Content-Type': 'application/json' },
          body: JSON.stringify({ agent_id: this.selectedAgent ?? undefined }),
        });
        this.consolResult = await r.json();
        await Promise.all([this.loadProposals(), this.loadHistory()]);
      } catch (e) {
        this.consolResult = { status: 'failed', error: String(e) };
      }
      this.consolidating = false;
    },

    copyId(id) { navigator.clipboard?.writeText(id); },

    headers() { return { Authorization: 'Bearer ' + this.apiKey }; },
    get(path) { return fetch(path, { headers: this.headers() }); },

    relTime(ts) {
      if (!ts) return '';
      const d = Date.now() - ts;
      if (d < 60000) return 'just now';
      if (d < 3600000) return Math.floor(d/60000) + 'm ago';
      if (d < 86400000) return Math.floor(d/3600000) + 'h ago';
      return Math.floor(d/86400000) + 'd ago';
    },
  };
}
</script>
</body>
</html>`;
}
