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
  /* Chart tokens. Validated against the chart well (#0f1117): see docs/dashboard.md */
  --chart-1: #338ced;
  --chart-2: #e76624;
  --chart-ok: #0aac23;
  --chart-warn: #fbb315;
  --chart-bad: #dc3c3d;
  --chart-grid: #2e3149;
  --chart-axis: #474b6b;
  --radius: 8px;
  --font: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}
*, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
[x-cloak] { display: none !important; }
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

/* Live panel */
.panel-head { display: flex; align-items: center; gap: .75rem; margin-bottom: .5rem; flex-wrap: wrap; }
.panel-head h3 { margin: 0; flex: 1; }
.panel-tools { display: flex; align-items: center; gap: .5rem; }
.live-status { display: flex; align-items: center; gap: .4rem; font-size: .74rem; color: var(--muted); margin-bottom: .875rem; }
.pulse { width: 7px; height: 7px; border-radius: 50%; background: var(--muted); opacity: .5; }
.pulse.on { background: var(--success); opacity: 1; animation: pulse 2s ease-in-out infinite; }
@keyframes pulse { 50% { opacity: .35; } }
@media (prefers-reduced-motion: reduce) { .pulse.on { animation: none; } }

/* Charts */
.chart-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(290px, 1fr)); gap: .75rem; margin-bottom: .75rem; align-items: start; }
.chart-card { background: var(--bg); border: 1px solid var(--border); border-radius: var(--radius); padding: .75rem .875rem .5rem; position: relative; margin: 0; }
.chart-card figcaption { display: flex; flex-wrap: wrap; align-items: baseline; gap: .05rem .5rem; margin-bottom: .35rem; }
.chart-title { font-size: .82rem; font-weight: 600; }
.chart-sub { font-size: .71rem; color: var(--muted); flex: 1 1 auto; }
.legend { flex: 0 0 100%; display: flex; gap: .875rem; margin-top: .1rem; font-size: .71rem; color: var(--muted); flex-wrap: wrap; }
.legend-item { display: inline-flex; align-items: center; gap: .3rem; }
.key-line { width: 14px; height: 2px; border-radius: 1px; }
.key-box { width: 9px; height: 9px; border-radius: 2px; }
.chart-frame { border-radius: 6px; }
.chart-frame:focus { outline: none; }
.chart-frame:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.chart { width: 100%; height: auto; display: block; }
.chart text { font-size: 10px; fill: var(--muted); font-variant-numeric: tabular-nums; }
.chart .grid-line { stroke: var(--chart-grid); stroke-width: 1; }
.chart .baseline { stroke: var(--chart-axis); stroke-width: 1; }
.chart .crosshair { stroke: var(--muted); stroke-width: 1; }
.chart .hit { fill: transparent; }
.chart .hit:focus { outline: none; }
.chart .hit:focus-visible { stroke: var(--accent); stroke-width: 1; }

.tip { position: absolute; top: .35rem; transform: translateX(-50%); background: #090b11; border: 1px solid var(--border); border-radius: 6px; padding: .4rem .55rem; font-size: .71rem; pointer-events: none; z-index: 5; box-shadow: 0 8px 20px rgba(0,0,0,.5); min-width: 104px; }
.tip-title { color: var(--muted); margin-bottom: .25rem; white-space: nowrap; }
.tip-row { display: flex; align-items: center; gap: .4rem; white-space: nowrap; }
.tip-val { font-weight: 600; font-variant-numeric: tabular-nums; margin-left: auto; padding-left: .5rem; }
.tip-name { color: var(--muted); }
.tip-key { width: 10px; height: 2px; border-radius: 1px; flex-shrink: 0; }

.kpi-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(112px, 1fr)); gap: .6rem; margin-bottom: .875rem; }
.tile { background: var(--bg); border: 1px solid var(--border); border-radius: 6px; padding: .55rem .7rem; }
.tile-label { font-size: .69rem; color: var(--muted); }
.tile-value { font-size: 1.3rem; font-weight: 600; line-height: 1.25; }
.tile-spark { width: 100%; height: 22px; display: block; margin-top: .15rem; }

.table-view { margin-top: .35rem; }
.table-view summary { cursor: pointer; color: var(--muted); font-size: .72rem; }
.table-view table { margin-top: .35rem; }

.rank-list { display: flex; flex-direction: column; gap: .35rem; }
.rank-row { display: grid; grid-template-columns: minmax(0, 1fr) minmax(60px, 34%) 36px; align-items: center; gap: .5rem; font-size: .76rem; }
.rank-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rank-track { height: 8px; background: var(--chart-grid); border-radius: 4px; overflow: hidden; }
.rank-fill { height: 100%; border-radius: 4px; background: var(--chart-1); transition: width .35s ease; }
.rank-val { text-align: right; font-variant-numeric: tabular-nums; color: var(--muted); }

.feed { list-style: none; display: flex; flex-direction: column; max-height: 232px; overflow-y: auto; }
.feed li { display: flex; align-items: center; gap: .5rem; padding: .3rem 0; border-bottom: 1px solid var(--border); font-size: .76rem; }
.feed li:last-child { border-bottom: 0; }
.feed li.fresh { animation: fresh 1.2s ease-out; }
@keyframes fresh { from { background: rgba(108, 142, 255, .16); } to { background: transparent; } }
@media (prefers-reduced-motion: reduce) { .feed li.fresh { animation: none; } }
.feed-op { font-weight: 600; white-space: nowrap; }
.feed-text { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted); }
.feed-ms { font-variant-numeric: tabular-nums; color: var(--muted); white-space: nowrap; }
.dot-err { background: var(--danger); }

/* Empty */
.empty { text-align: center; padding: 3rem 1rem; color: var(--muted); }
.empty p { margin-top: .5rem; font-size: .875rem; }

/* Spinner */
.spin { display: inline-block; width: 14px; height: 14px; border: 2px solid currentColor; border-top-color: transparent; border-radius: 50%; animation: spin .6s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }

.logout-btn { background: none; border: none; color: var(--muted); font-size: .8rem; cursor: pointer; padding: .25rem .5rem; border-radius: 4px; }
.logout-btn:hover { color: var(--text); }
@media (max-width: 760px) {
  .app { grid-template-columns: 1fr; }
  .sidebar { border-right: 0; border-bottom: 1px solid var(--border); }
  .main { padding: 1rem .75rem; }
  .chart-card { padding: .625rem .625rem .35rem; }
}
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

    <!-- Live: what is happening right now -->
    <section class="consol-panel" x-show="live" x-cloak>
      <div class="panel-head">
        <h3>Live performance</h3>
        <div class="panel-tools">
          <select aria-label="Live window" x-model.number="liveMinutes" @change="liveWindow($event)" style="width:auto">
            <option value="15">Last 15 min</option>
            <option value="30">Last 30 min</option>
            <option value="60">Last 60 min</option>
          </select>
          <button class="btn btn-ghost btn-sm" @click="toggleLive()" x-text="liveOn ? 'Pause' : 'Resume'"></button>
        </div>
      </div>
      <p class="live-status">
        <span class="pulse" :class="{ on: liveOn }"></span>
        <span x-text="liveOn ? (liveMode === 'socket' ? 'Pushed live · ' : 'Polled every few seconds · ') + relTime(liveAt) : 'Paused · showing ' + relTime(liveAt)"></span>
      </p>

      <div class="kpi-row">
        <template x-for="t in liveTiles()" :key="t.label">
          <div class="tile" :title="t.help">
            <div class="tile-label" x-text="t.label"></div>
            <div class="tile-value" x-text="t.value"></div>
            <svg class="tile-spark" viewBox="0 0 100 22" preserveAspectRatio="none" aria-hidden="true" x-show="t.path">
              <path :d="t.path" fill="none" stroke="var(--muted)" stroke-width="1.5" vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round"/>
              <circle cx="100" :cy="t.endY" r="2.5" fill="var(--chart-1)"/>
            </svg>
          </div>
        </template>
      </div>

      <div class="chart-grid">
        <!-- Latency -->
        <figure class="chart-card">
          <figcaption>
            <span class="chart-title">Latency</span>
            <span class="chart-sub">milliseconds per request</span>
            <span class="legend">
              <span class="legend-item"><span class="key-line" style="background:var(--chart-1)"></span>Typical (p50)</span>
              <span class="legend-item"><span class="key-line" style="background:var(--chart-2)"></span>Slowest 5% (p95)</span>
            </span>
          </figcaption>
          <div class="chart-frame" tabindex="0" role="img" :aria-label="chartLabel('latency')"
               @pointermove="hoverAt($event, 'latency')" @pointerleave="clearHover('latency')"
               @focus="stepHover('latency', 0)" @blur="clearHover('latency')"
               @keydown.left.prevent="stepHover('latency', -1)" @keydown.right.prevent="stepHover('latency', 1)">
            <svg class="chart" viewBox="0 0 720 190" aria-hidden="true" x-html="latencySvg()"></svg>
          </div>
          <div class="tip" x-show="hovLatency != null" x-cloak :style="{ left: tipLeft('latency'), transform: tipShift('latency') }">
            <div class="tip-title" x-text="tipTitle('latency')"></div>
            <template x-for="r in latencyTip()" :key="r.name">
              <div class="tip-row">
                <span class="tip-key" :style="'background:' + r.color"></span>
                <span class="tip-name" x-text="r.name"></span>
                <span class="tip-val" x-text="r.value"></span>
              </div>
            </template>
          </div>
          <details class="table-view">
            <summary>Table</summary>
            <div class="table-wrap">
              <table>
                <thead><tr><th>Minute</th><th>Requests</th><th>Typical ms</th><th>Slowest 5% ms</th><th>Errors</th></tr></thead>
                <tbody>
                  <template x-for="b in live?.buckets ?? []" :key="b.t">
                    <tr><td x-text="tipTime(b.t, 60000)"></td><td x-text="b.ops"></td><td x-text="b.p50_ms ?? '—'"></td><td x-text="b.p95_ms ?? '—'"></td><td x-text="b.errors"></td></tr>
                  </template>
                </tbody>
              </table>
            </div>
          </details>
        </figure>

        <!-- Search outcomes -->
        <figure class="chart-card">
          <figcaption>
            <span class="chart-title">Search outcomes</span>
            <span class="chart-sub">every search, by result</span>
            <span class="legend">
              <span class="legend-item"><span class="key-box" style="background:var(--chart-ok)"></span>Matched</span>
              <span class="legend-item"><span class="key-box" style="background:var(--chart-warn)"></span>Weak only</span>
              <span class="legend-item"><span class="key-box" style="background:var(--chart-bad)"></span>Nothing</span>
            </span>
          </figcaption>
          <div class="chart-frame" tabindex="0" role="img" :aria-label="chartLabel('outcomes')"
               @pointermove="hoverAt($event, 'outcomes')" @pointerleave="clearHover('outcomes')"
               @focus="stepHover('outcomes', 0)" @blur="clearHover('outcomes')"
               @keydown.left.prevent="stepHover('outcomes', -1)" @keydown.right.prevent="stepHover('outcomes', 1)">
            <svg class="chart" viewBox="0 0 720 190" aria-hidden="true" x-html="outcomesSvg()"></svg>
          </div>
          <div class="tip" x-show="hovOutcomes != null" x-cloak :style="{ left: tipLeft('outcomes'), transform: tipShift('outcomes') }">
            <div class="tip-title" x-text="tipTitle('outcomes')"></div>
            <template x-for="r in outcomeTip()" :key="r.name">
              <div class="tip-row">
                <span class="tip-key" :style="'background:' + r.color"></span>
                <span class="tip-name" x-text="r.name"></span>
                <span class="tip-val" x-text="r.value"></span>
              </div>
            </template>
          </div>
          <details class="table-view">
            <summary>Table</summary>
            <div class="table-wrap">
              <table>
                <thead><tr><th>Minute</th><th>Matched</th><th>Weak only</th><th>Nothing</th><th>Hit rate</th></tr></thead>
                <tbody>
                  <template x-for="b in live?.buckets ?? []" :key="b.t">
                    <tr><td x-text="tipTime(b.t, 60000)"></td><td x-text="b.hits"></td><td x-text="b.weak_only"></td><td x-text="b.empty - b.weak_only"></td><td x-text="pct(b.searches ? b.hits / b.searches : null)"></td></tr>
                  </template>
                </tbody>
              </table>
            </div>
          </details>
        </figure>
      </div>

      <div class="chart-grid">
        <!-- Most recalled -->
        <figure class="chart-card">
          <figcaption>
            <span class="chart-title">Most recalled memories</span>
            <span class="chart-sub">searches that returned each one</span>
          </figcaption>
          <div class="rank-list" style="margin-top:.4rem">
            <template x-for="m in live?.top_memories ?? []" :key="m.id">
              <div class="rank-row" :title="m.summary">
                <span class="rank-label" x-text="m.summary"></span>
                <span class="rank-track"><span class="rank-fill" :style="'width:' + barPct(m.hits, topHits()) + '%'"></span></span>
                <span class="rank-val" x-text="m.hits"></span>
              </div>
            </template>
          </div>
          <p class="mem-age" x-show="!(live?.top_memories ?? []).length">No memory has been recalled in this window.</p>
          <details class="table-view">
            <summary>Table</summary>
            <div class="table-wrap">
              <table>
                <thead><tr><th>Memory</th><th>Matched</th><th>Weak</th></tr></thead>
                <tbody>
                  <template x-for="m in live?.top_memories ?? []" :key="m.id">
                    <tr><td x-text="m.summary"></td><td x-text="m.hits"></td><td x-text="m.weak"></td></tr>
                  </template>
                </tbody>
              </table>
            </div>
          </details>
        </figure>

        <!-- Activity -->
        <figure class="chart-card">
          <figcaption>
            <span class="chart-title">Activity</span>
            <span class="chart-sub">newest first</span>
          </figcaption>
          <ul class="feed" style="margin-top:.4rem">
            <template x-for="(e, i) in live?.events ?? []" :key="e.ts + e.op + i">
              <li :class="{ fresh: i === 0 && liveOn }">
                <span class="status-dot" :class="e.ok ? 'dot-ok' : 'dot-err'"></span>
                <span class="feed-op" x-text="opLabel(e.op)"></span>
                <span class="feed-text" x-text="eventText(e)"></span>
                <span class="feed-ms" x-text="e.latency_ms + ' ms'"></span>
                <span class="mem-age" x-text="relTime(e.ts)"></span>
              </li>
            </template>
          </ul>
          <p class="mem-age" x-show="!(live?.events ?? []).length">Nothing yet. Searches and saves appear here as they happen.</p>
        </figure>
      </div>
    </section>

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
      <div class="chart-grid">
        <!-- Search outcomes over the period -->
        <figure class="chart-card">
          <figcaption>
            <span class="chart-title">Search outcomes</span>
            <span class="chart-sub" x-text="bucketName()"></span>
            <span class="legend">
              <span class="legend-item"><span class="key-box" style="background:var(--chart-ok)"></span>Matched</span>
              <span class="legend-item"><span class="key-box" style="background:var(--chart-warn)"></span>Weak only</span>
              <span class="legend-item"><span class="key-box" style="background:var(--chart-bad)"></span>Nothing</span>
            </span>
          </figcaption>
          <div class="chart-frame" tabindex="0" role="img" :aria-label="chartLabel('period')"
               @pointermove="hoverAt($event, 'period')" @pointerleave="clearHover('period')"
               @focus="stepHover('period', 0)" @blur="clearHover('period')"
               @keydown.left.prevent="stepHover('period', -1)" @keydown.right.prevent="stepHover('period', 1)">
            <svg class="chart" viewBox="0 0 720 190" aria-hidden="true" x-html="periodSvg()"></svg>
          </div>
          <div class="tip" x-show="hovPeriod != null" x-cloak :style="{ left: tipLeft('period'), transform: tipShift('period') }">
            <div class="tip-title" x-text="tipTitle('period')"></div>
            <template x-for="r in periodTip()" :key="r.name">
              <div class="tip-row">
                <span class="tip-key" :style="'background:' + r.color"></span>
                <span class="tip-name" x-text="r.name"></span>
                <span class="tip-val" x-text="r.value"></span>
              </div>
            </template>
          </div>
          <details class="table-view">
            <summary>Table</summary>
            <div class="table-wrap">
              <table>
                <thead><tr><th>Bucket</th><th>Matched</th><th>Weak only</th><th>Nothing</th><th>Hit rate</th></tr></thead>
                <tbody>
                  <template x-for="b in metrics?.series?.buckets ?? []" :key="b.t">
                    <tr><td x-text="tipTime(b.t, metrics?.series?.bucket_ms)"></td><td x-text="b.hits"></td><td x-text="b.weak_only"></td><td x-text="b.empty - b.weak_only"></td><td x-text="pct(b.searches ? b.hits / b.searches : null)"></td></tr>
                  </template>
                </tbody>
              </table>
            </div>
          </details>
        </figure>

        <!-- Slowest operations -->
        <figure class="chart-card">
          <figcaption>
            <span class="chart-title">Slowest operations</span>
            <span class="chart-sub">slowest 5%, milliseconds</span>
          </figcaption>
          <div class="rank-list" style="margin-top:.4rem">
            <template x-for="o in slowestOps()" :key="o.op">
              <div class="rank-row" :title="o.count + ' calls · typical ' + (o.p50_ms ?? '—') + ' ms'">
                <span class="rank-label" x-text="opLabel(o.op)"></span>
                <span class="rank-track"><span class="rank-fill" :style="'width:' + barPct(o.p95_ms ?? 0, slowestHits()) + '%'"></span></span>
                <span class="rank-val" x-text="o.p95_ms ?? '—'"></span>
              </div>
            </template>
          </div>
          <details class="table-view">
            <summary>Table</summary>
            <div class="table-wrap">
              <table>
                <thead><tr><th>Operation</th><th>Calls</th><th>Typical ms</th><th>Slowest 5% ms</th><th>Errors</th></tr></thead>
                <tbody>
                  <template x-for="o in metrics?.operations ?? []" :key="o.op">
                    <tr><td x-text="o.op"></td><td x-text="o.count"></td><td x-text="o.p50_ms"></td><td x-text="o.p95_ms"></td><td x-text="pct(o.error_rate)"></td></tr>
                  </template>
                </tbody>
              </table>
            </div>
          </details>
        </figure>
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

    <!-- Share groups -->
    <details class="consol-panel">
      <summary style="cursor:pointer;font-size:.9rem;font-weight:600">Share groups</summary>
      <p style="margin-top:.75rem">Agents in a group see each other's memories: facts about you everywhere, facts about a project only while working in it. Facts about an agent's own setup stay private, and so does everything from an agent in no group.</p>
      <div class="consol-result fail" x-show="groupError" x-text="groupError" x-cloak></div>
      <form style="display:flex;gap:.75rem;flex-wrap:wrap;align-items:center" @submit.prevent="createGroup()">
        <input type="text" aria-label="Group name" x-model="newGroup" placeholder="Group name" required maxlength="100" style="width:auto;flex:1;min-width:140px">
        <button class="btn btn-primary btn-sm">Create group</button>
      </form>
      <template x-for="g in groups" :key="g.id">
        <div style="margin-top:1rem">
          <div class="history-row">
            <div style="flex:1"><strong x-text="g.name"></strong>
              <span class="mem-age" x-text="count(g.agents.length, 'agent') + ' · ' + count(g.memories, 'group-wide memory', 'group-wide memories')"></span></div>
            <button class="btn btn-ghost btn-sm" @click="renameGroup(g)">Rename</button>
            <button class="btn btn-danger btn-sm" x-show="!g.agents.length" @click="deleteGroup(g)">Delete</button>
          </div>
          <template x-for="p in g.projects" :key="p.name">
            <div class="history-row" style="padding-left:1rem">
              <div style="flex:1"><span x-text="p.name"></span>
                <span class="mem-age" x-text="count(p.memories, 'memory', 'memories') + (p.aliases.length ? ' · also ' + p.aliases.join(', ') : '')"></span></div>
              <button class="btn btn-ghost btn-sm" @click="renameProject(g, p)">Rename or merge</button>
            </div>
          </template>
        </div>
      </template>
      <div class="section-title" style="margin-top:1.25rem" x-show="groupAgents.length">Which group each agent is in</div>
      <template x-for="a in groupAgents" :key="a.agent_id">
        <div class="history-row">
          <div style="flex:1" x-text="a.agent_id"></div>
          <select :aria-label="'Group for ' + a.agent_id" style="width:auto" @change="setGroup(a, $event.target.value)">
            <option value="" :selected="!a.group_id">No group</option>
            <template x-for="g in groups" :key="g.id"><option :value="g.id" :selected="g.id === a.group_id" x-text="g.name"></option></template>
          </select>
        </div>
      </template>
    </details>

    <!-- Agent keys -->
    <details class="consol-panel">
      <summary style="cursor:pointer;font-size:.9rem;font-weight:600">Agent keys</summary>
      <p style="margin-top:.75rem">Give each agent its own key. It can only read and change what that agent is allowed to, and cannot use this dashboard. Agents that approve themselves in the browser (Claude Code: <code>/mcp</code> → Authenticate) appear here too.</p>
      <form style="display:flex;gap:.75rem;flex-wrap:wrap;align-items:center" @submit.prevent="createKey()">
        <input type="text" aria-label="Agent ID" x-model="newKeyAgent" placeholder="Agent ID" required style="width:auto;flex:1;min-width:140px">
        <select aria-label="Share group" x-model="newKeyGroup" x-show="groups.length" style="width:auto" title="An agent already in a group stays there">
          <template x-for="g in groups" :key="g.id"><option :value="g.id" x-text="g.name"></option></template>
          <option value="">No group</option>
        </select>
        <button class="btn btn-primary btn-sm">Create key</button>
      </form>
      <div class="consol-result success" x-show="createdKey" x-cloak>
        Copy this now, it is not shown again:<br><code style="word-break:break-all" x-text="createdKey"></code>
      </div>
      <template x-for="k in keys" :key="k.id">
        <div class="history-row">
          <div style="flex:1"><span x-text="k.agent_id"></span>
            <span class="tag" style="margin-left:.4rem" x-show="k.kind === 'oauth'" x-text="k.client_name || 'OAuth app'"></span>
            <span class="mem-age" x-text="k.revoked_at ? 'revoked ' + relTime(k.revoked_at) : 'created ' + relTime(k.created_at)"></span></div>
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
                <span class="class-badge level" x-text="levelName(m)"></span>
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
                <button class="btn btn-ghost btn-sm" x-show="m.superseded_by" @click="restoreMem(m)">Restore</button>
                <select aria-label="Who can see this memory" style="width:auto" x-show="movesFor(m).length > 1" @change="moveMem(m, $event.target.value)">
                  <template x-for="o in movesFor(m)" :key="o.value"><option :value="o.value" :selected="o.value === m.scope + ':' + (m.scope_id ?? '')" x-text="o.label"></option></template>
                </select>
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
    live: null,
    liveOn: true,
    liveMinutes: 30,
    liveAt: null,
    liveTimer: null,
    liveSocket: null,
    liveWatchdog: null,
    liveMode: 'poll',
    hovLatency: null,
    hovOutcomes: null,
    hovPeriod: null,
    keys: [],
    newKeyAgent: '',
    newKeyGroup: '',
    groups: [],
    groupAgents: [],
    newGroup: '',
    groupError: '',
    createdKey: '',

    async init() {
      const saved = sessionStorage.getItem('mcp-key');
      document.addEventListener('visibilitychange', () => {
        if (!this.authed) return;
        if (document.hidden) { this.closeLive(); return; }
        if (!this.liveOn) return;
        this.connectLive();
        this.loadLive();
      });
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
        await Promise.all([this.loadAgents(), this.loadMemories(), this.loadHistory(), this.loadProposals(), this.loadMetrics(), this.loadLive(), this.loadKeys(), this.loadGroups()]);
        this.newKeyGroup = this.groups[0]?.id ?? '';
        this.startLive();
      } catch { this.loginError = 'Could not reach server.'; }
      finally { this.loggingIn = false; }
    },

    logout() {
      this.closeLive();
      this.stopLive();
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

    // Live: pushed from the hub over a WebSocket. Polling is the fallback, and the safety net if
    // the hub ever goes quiet, so the panel is never worse than it was before the socket existed.
    async loadLive() {
      const r = await this.get('/api/live?minutes=' + this.liveMinutes);
      if (!r.ok) return;
      this.applyLive(await r.json(), false);
    },

    /** One place for every snapshot, so the pushed copy and the polled copy behave the same. */
    applyLive(next, pushed) {
      if (pushed) this.liveMode = 'socket';
      // The sidebar is part of the snapshot: new agents and memory counts follow without a reload
      if (next.sidebar) {
        this.stats = next.sidebar.stats;
        this.agents = next.sidebar.agents;
      }
      this.live = next;
      this.liveAt = Date.now();
    },

    async liveWindow(e) {
      this.liveMinutes = Number(e.target.value) || 30;
      await this.loadLive();
      this.connectLive();
    },

    connectLive() {
      this.closeLive();
      if (!this.liveOn || !this.authed) return;
      const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = scheme + '//' + location.host + '/api/live/socket?minutes=' + this.liveMinutes;
      // The key rides in the subprotocol: a WebSocket cannot carry an Authorization header.
      // Backslashes are doubled because this whole script lives inside a template literal.
      let token;
      try { token = 'live-key.' + btoa(this.apiKey).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, ''); } catch { return; }
      let socket;
      try { socket = new WebSocket(url, ['live', token]); } catch { return; }
      this.liveSocket = socket;
      socket.onmessage = e => this.applyLive(JSON.parse(e.data), true);
      socket.onclose = () => {
        if (this.liveSocket !== socket) return;
        this.liveSocket = null;
        this.liveMode = 'poll';
        this.retryLive();
      };
      // Nothing arrived: try again rather than wait on a socket that never opens
      this.liveWatchdog = setTimeout(() => { if (this.liveMode !== 'socket') this.connectLive(); }, 4000);
    },

    retryLive() {
      if (this.liveWatchdog) clearTimeout(this.liveWatchdog);
      this.liveWatchdog = setTimeout(() => {
        this.liveWatchdog = null;
        if (this.liveOn && this.authed) this.connectLive();
      }, 4000);
    },

    closeLive() {
      if (this.liveWatchdog) clearTimeout(this.liveWatchdog);
      this.liveWatchdog = null;
      const socket = this.liveSocket;
      this.liveSocket = null;
      this.liveMode = 'poll';
      if (socket) {
        socket.onclose = null;
        socket.onmessage = null;
        try { socket.close(); } catch { }
      }
    },

    startLive() {
      this.stopLive();
      if (!this.liveOn) return;
      this.connectLive();
      this.liveTimer = setInterval(() => {
        if (document.hidden) return;
        if (this.liveMode !== 'socket') this.loadLive();
      }, 3000);
    },

    stopLive() {
      if (this.liveTimer) clearInterval(this.liveTimer);
      this.liveTimer = null;
    },

    toggleLive() {
      this.liveOn = !this.liveOn;
      if (this.liveOn) { this.loadLive(); this.startLive(); }
      else { this.closeLive(); this.stopLive(); }
    },

    ms(n) { return n == null ? '—' : Math.round(n) + ' ms'; },

    sparkPath(values) {
      const n = values.length;
      if (n < 2) return '';
      const max = Math.max(1, ...values);
      let d = '';
      values.forEach((v, i) => {
        d += (i ? ' L' : 'M') + (i / (n - 1) * 100).toFixed(1) + ' ' + (21 - (v / max) * 19).toFixed(1);
      });
      return d;
    },

    sparkEnd(values) {
      const max = Math.max(1, ...values);
      return (21 - ((values[values.length - 1] || 0) / max) * 19).toFixed(1);
    },

    liveTiles() {
      const l = this.live;
      if (!l) return [];
      const t = l.totals;
      const ops = l.buckets.map(b => b.ops);
      const searches = l.buckets.map(b => b.searches);
      const errors = l.buckets.map(b => b.errors);
      return [
        { label: 'Requests', value: t.ops, help: 'Operations recorded in this window', path: this.sparkPath(ops), endY: this.sparkEnd(ops) },
        { label: 'Searches', value: t.searches, help: 'Recalls that had a query', path: this.sparkPath(searches), endY: this.sparkEnd(searches) },
        { label: 'Hit rate', value: this.pct(t.hit_rate), help: 'Searches that returned at least one confident match', path: '', endY: 0 },
        { label: 'Typical', value: this.ms(t.p50_ms), help: 'Half of requests finish faster than this', path: '', endY: 0 },
        { label: 'Slowest 5%', value: this.ms(t.p95_ms), help: '95% of requests finish faster than this', path: '', endY: 0 },
        { label: 'Errors', value: t.errors, help: 'Failed operations in this window', path: this.sparkPath(errors), endY: this.sparkEnd(errors) },
      ];
    },

    // Charts are plain SVG strings. Everything in them is a number or a time, never text from the API.
    geom(n) {
      const W = 720, H = 190, L = 42, R = 14, T = 10, B = 22;
      const plotW = W - L - R, plotH = H - T - B;
      return { W, H, L, R, T, B, plotW, plotH, band: plotW / Math.max(1, n), step: n > 1 ? plotW / (n - 1) : 0 };
    },

    niceMax(v) {
      if (!v || v <= 0 || !isFinite(v)) return 1;
      const p = Math.pow(10, Math.floor(Math.log10(v)));
      const f = v / p;
      return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
    },

    yFor(v, max, g) { return g.T + g.plotH * (1 - v / max); },

    linePath(values, max, g) {
      let d = '', open = false;
      values.forEach((v, i) => {
        if (v == null) { open = false; return; }
        d += (open ? 'L' : 'M') + (g.L + i * g.step).toFixed(1) + ' ' + this.yFor(v, max, g).toFixed(1) + ' ';
        open = true;
      });
      return d.trim();
    },

    dot(x, y, color) {
      return '<circle cx="' + x.toFixed(1) + '" cy="' + y.toFixed(1) + '" r="4" fill="' + color + '" stroke="var(--bg)" stroke-width="2"></circle>';
    },

    gridlines(g, max) {
      let s = '';
      for (let k = 0; k <= 2; k++) {
        const v = max * k / 2;
        const y = this.yFor(v, max, g);
        s += '<line class="grid-line" x1="' + g.L + '" x2="' + (g.W - g.R) + '" y1="' + y.toFixed(1) + '" y2="' + y.toFixed(1) + '"></line>';
        s += '<text x="' + (g.L - 6) + '" y="' + (y + 3).toFixed(1) + '" text-anchor="end">' + Math.round(v) + '</text>';
      }
      return s;
    },

    axisLabels(buckets, g, center, bucketMs) {
      const n = buckets.length;
      if (!n) return '';
      const stride = Math.max(1, Math.ceil((n - 1) / 4));
      let s = '';
      for (let i = 0; i < n; i += stride) {
        const x = center ? g.L + i * g.band + g.band / 2 : g.L + i * g.step;
        s += '<text x="' + x.toFixed(1) + '" y="' + (g.H - 6) + '" text-anchor="' + (i === 0 ? 'start' : 'middle') + '">' + this.tipTime(buckets[i].t, bucketMs) + '</text>';
      }
      return s;
    },

    latencySvg() {
      const buckets = this.bucketsFor('latency');
      if (!buckets.length) return '';
      const g = this.geom(buckets.length);
      const vals = [];
      buckets.forEach(b => { if (b.p50_ms != null) vals.push(b.p50_ms); if (b.p95_ms != null) vals.push(b.p95_ms); });
      const max = this.niceMax(Math.max(1, ...vals));
      let s = this.gridlines(g, max);
      s += '<path d="' + this.linePath(buckets.map(b => b.p50_ms), max, g) + '" fill="none" stroke="var(--chart-1)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"></path>';
      s += '<path d="' + this.linePath(buckets.map(b => b.p95_ms), max, g) + '" fill="none" stroke="var(--chart-2)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"></path>';
      s += this.axisLabels(buckets, g, false, 60000);
      const b = buckets[this.hovLatency];
      if (b) {
        const x = g.L + this.hovLatency * g.step;
        s += '<line class="crosshair" x1="' + x.toFixed(1) + '" x2="' + x.toFixed(1) + '" y1="' + g.T + '" y2="' + (g.T + g.plotH) + '"></line>';
        if (b.p50_ms != null) s += this.dot(x, this.yFor(b.p50_ms, max, g), 'var(--chart-1)');
        if (b.p95_ms != null) s += this.dot(x, this.yFor(b.p95_ms, max, g), 'var(--chart-2)');
      }
      return s;
    },

    stackSvg(buckets, bucketMs, hover) {
      if (!buckets.length) return '';
      const g = this.geom(buckets.length);
      const max = this.niceMax(Math.max(1, ...buckets.map(b => b.hits + b.empty)));
      const barW = Math.min(24, g.band * 0.6);
      const base = g.T + g.plotH;
      let s = this.gridlines(g, max);
      s += '<line class="baseline" x1="' + g.L + '" x2="' + (g.W - g.R) + '" y1="' + base + '" y2="' + base + '"></line>';
      buckets.forEach((b, i) => {
        if (i === hover) {
          s += '<rect x="' + (g.L + i * g.band).toFixed(1) + '" y="' + g.T + '" width="' + g.band.toFixed(1) + '" height="' + g.plotH + '" fill="rgba(255,255,255,0.05)" rx="3"></rect>';
        }
        const x = g.L + i * g.band + (g.band - barW) / 2;
        const parts = [
          [b.hits, 'var(--chart-ok)'],
          [b.weak_only, 'var(--chart-warn)'],
          [Math.max(0, b.empty - b.weak_only), 'var(--chart-bad)'],
        ].filter(p => p[0] > 0);
        let cum = 0;
        parts.forEach(([v, color], idx) => {
          const hFull = g.plotH * (v / max);
          const yTop = base - g.plotH * ((cum + v) / max);
          const gap = idx > 0 ? 2 : 0;
          const rx = idx === parts.length - 1 ? 3 : 0;
          s += '<rect x="' + x.toFixed(1) + '" y="' + (yTop + gap).toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + Math.max(1, hFull - gap).toFixed(1) + '" rx="' + rx + '" fill="' + color + '"></rect>';
          cum += v;
        });
      });
      s += this.axisLabels(buckets, g, true, bucketMs);
      return s;
    },

    outcomesSvg() {
      return this.stackSvg(this.bucketsFor('outcomes'), 60000, this.hovOutcomes);
    },

    periodSvg() {
      const series = this.metrics && this.metrics.series;
      return this.stackSvg(series ? series.buckets : [], series ? series.bucket_ms : 86400000, this.hovPeriod);
    },

    bucketsFor(which) {
      if (which === 'period') return (this.metrics && this.metrics.series && this.metrics.series.buckets) || [];
      return (this.live && this.live.buckets) || [];
    },

    setHover(which, i) {
      if (which === 'latency') this.hovLatency = i;
      else if (which === 'outcomes') this.hovOutcomes = i;
      else this.hovPeriod = i;
    },

    hoverAt(e, which) {
      const rect = e.currentTarget.getBoundingClientRect();
      const buckets = this.bucketsFor(which);
      if (!rect.width || !buckets.length) return;
      const x = (e.clientX - rect.left) / rect.width * 720;
      const g = this.geom(buckets.length);
      const i = which === 'latency' ? Math.round((x - g.L) / (g.step || 1)) : Math.floor((x - g.L) / g.band);
      this.setHover(which, Math.max(0, Math.min(buckets.length - 1, i)));
    },

    clearHover(which) { this.setHover(which, null); },

    stepHover(which, delta) {
      const buckets = this.bucketsFor(which);
      const n = buckets.length;
      if (!n) return;
      const current = which === 'latency' ? this.hovLatency : which === 'outcomes' ? this.hovOutcomes : this.hovPeriod;
      if (current == null && !delta) {
        // Landing on the chart shows the newest bucket that has something in it, not an empty current minute
        let last = n - 1;
        while (last > 0 && !buckets[last].ops) last--;
        this.setHover(which, last);
        return;
      }
      const next = current == null ? (delta < 0 ? 0 : n - 1) : current + delta;
      this.setHover(which, Math.max(0, Math.min(n - 1, next)));
    },

    // The box sits on the far side of the crosshair, so it never covers the point it describes
    tipPct(which) {
      const i = which === 'latency' ? this.hovLatency : which === 'outcomes' ? this.hovOutcomes : this.hovPeriod;
      const buckets = this.bucketsFor(which);
      if (i == null || !buckets.length) return 50;
      const g = this.geom(buckets.length);
      const x = which === 'latency' ? g.L + i * g.step : g.L + i * g.band + g.band / 2;
      return Math.max(0, Math.min(100, x / g.W * 100));
    },

    tipLeft(which) {
      const pct = this.tipPct(which);
      return (pct < 50 ? Math.min(pct + 2.5, 52) : Math.max(pct - 2.5, 48)) + '%';
    },

    tipShift(which) {
      return this.tipPct(which) < 50 ? 'translateX(0)' : 'translateX(-100%)';
    },

    latencyTip() {
      const b = this.bucketsFor('latency')[this.hovLatency];
      if (!b) return [];
      return [
        { name: 'Typical', value: this.ms(b.p50_ms), color: 'var(--chart-1)' },
        { name: 'Slowest 5%', value: this.ms(b.p95_ms), color: 'var(--chart-2)' },
        { name: 'Requests', value: b.ops, color: 'transparent' },
      ];
    },

    outcomeTip() {
      const b = this.bucketsFor('outcomes')[this.hovOutcomes];
      return b ? this.outcomeRows(b) : [];
    },

    periodTip() {
      const b = this.bucketsFor('period')[this.hovPeriod];
      return b ? this.outcomeRows(b) : [];
    },

    outcomeRows(b) {
      return [
        { name: 'Matched', value: b.hits, color: 'var(--chart-ok)' },
        { name: 'Weak only', value: b.weak_only, color: 'var(--chart-warn)' },
        { name: 'Nothing', value: b.empty - b.weak_only, color: 'var(--chart-bad)' },
        { name: 'Hit rate', value: this.pct(b.searches ? b.hits / b.searches : null), color: 'transparent' },
      ];
    },

    tipTitle(which) {
      const i = which === 'latency' ? this.hovLatency : which === 'outcomes' ? this.hovOutcomes : this.hovPeriod;
      const b = this.bucketsFor(which)[i];
      if (!b) return '';
      const span = which === 'period' ? (this.metrics && this.metrics.series ? this.metrics.series.bucket_ms : 86400000) : 60000;
      return this.tipTime(b.t, span);
    },

    tipTime(t, bucketMs) {
      if (t == null) return '';
      const span = bucketMs || 60000;
      const d = new Date(t);
      if (span < 3600000) return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      if (span < 86400000) {
        return d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + String(d.getHours()).padStart(2, '0') + ':00';
      }
      return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
    },

    bucketName() {
      const bm = this.metrics && this.metrics.series ? this.metrics.series.bucket_ms : 0;
      if (!bm) return '';
      if (bm < 3600000) return 'per minute';
      if (bm < 86400000) return 'per ' + (bm / 3600000) + ' hours';
      const days = bm / 86400000;
      return days === 1 ? 'per day' : 'per ' + days + ' days';
    },

    chartLabel(which) {
      if (which === 'latency') {
        const t = this.live && this.live.totals;
        if (!t) return 'Latency, no data yet';
        return 'Latency per minute over the last ' + this.liveMinutes + ' minutes. Typical ' + this.ms(t.p50_ms) + ', slowest 5% ' + this.ms(t.p95_ms) + ', ' + t.errors + ' errors.';
      }
      const buckets = this.bucketsFor(which);
      const sum = k => buckets.reduce((a, b) => a + (k === 'empty' ? b.empty - b.weak_only : b[k]), 0);
      return 'Searches by outcome. ' + sum('hits') + ' matched, ' + sum('weak_only') + ' weak only, ' + sum('empty') + ' found nothing.';
    },

    opLabel(op) {
      const names = {
        recall_memories: 'recall', store_memory: 'store', start_session: 'session start',
        get_memory: 'get memory', update_memory: 'update', delete_memory: 'delete',
        update_working_state: 'working state', supersede_memory: 'supersede',
        recall_feedback: 'feedback', consolidate_memories: 'consolidate',
        proposal_apply: 'merge approved', proposal_reject: 'merge rejected', proposal_undo: 'merge undone',
        maintenance: 'maintenance', list_agents: 'list agents', get_current_time: 'time',
      };
      return names[op] || op;
    },

    eventText(e) {
      const d = e.detail || {};
      let text = '';
      if (d.error) text = String(d.error).slice(0, 100);
      else if (d.query) text = '"' + String(d.query).slice(0, 70) + '"';
      else if (d.task) text = '"' + String(d.task).slice(0, 70) + '"';
      else if (d.stored === true) text = 'saved';
      else if (d.duplicate) text = 'duplicate, not saved';
      else if (d.helpful != null) text = d.helpful ? 'helpful' : 'not helpful';
      else if (d.id) text = String(d.id);
      return (e.agent_id ? e.agent_id + ' · ' : '') + text;
    },

    topHits() {
      const list = (this.live && this.live.top_memories) || [];
      return list.reduce((a, m) => Math.max(a, m.hits + m.weak), 0);
    },

    barPct(v, max) { return max > 0 ? Math.round((v / max) * 100) : 0; },

    slowestOps() {
      const ops = (this.metrics && this.metrics.operations) || [];
      return ops.slice().sort((a, b) => (b.p95_ms || 0) - (a.p95_ms || 0)).slice(0, 8);
    },

    slowestHits() {
      return this.slowestOps().reduce((a, o) => Math.max(a, o.p95_ms || 0), 0);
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
        body: JSON.stringify({ agent_id: this.newKeyAgent, group_id: this.newKeyGroup }),
      });
      const data = await r.json();
      this.createdKey = r.ok ? data.key : '';
      if (r.ok) this.newKeyAgent = '';
      await Promise.all([this.loadKeys(), this.loadGroups()]);
    },

    async loadGroups() {
      const r = await this.get('/api/groups');
      const data = r.ok ? await r.json() : { groups: [], agents: [] };
      this.groups = data.groups;
      this.groupAgents = data.agents;
    },

    /** Sends one change, shows what went wrong if anything did, and reloads what it may have affected. */
    async changeGroups(method, path, body) {
      this.groupError = '';
      const r = await fetch(path, {
        method,
        headers: { ...this.headers(), 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = await r.json();
      if (!r.ok) this.groupError = data.error;
      await Promise.all([this.loadGroups(), this.loadMemories()]);
      return r.ok ? data : null;
    },

    async createGroup() {
      if (await this.changeGroups('POST', '/api/groups', { name: this.newGroup })) this.newGroup = '';
    },

    async renameGroup(g) {
      const name = prompt('New name for ' + g.name, g.name);
      if (name && name !== g.name) await this.changeGroups('PATCH', '/api/groups/' + g.id, { name });
    },

    async deleteGroup(g) {
      if (confirm('Delete the group ' + g.name + '?')) await this.changeGroups('DELETE', '/api/groups/' + g.id);
    },

    async renameProject(g, p) {
      const others = g.projects.filter(x => x.name !== p.name).map(x => x.name).join(', ');
      const to = prompt('New name for ' + p.name + (others ? '. To merge it, type the name of another project: ' + others : ''), p.name);
      if (!to || to === p.name) return;
      const path = '/api/groups/' + g.id + '/rename-project';
      const r = await this.changeGroups('POST', path, { from: p.name, to });
      if (r?.needs_merge && confirm('Merge ' + p.name + ' into ' + r.name + '? Their memories cannot be told apart afterwards.')) {
        await this.changeGroups('POST', path, { from: p.name, to, merge: true });
      }
    },

    async setGroup(a, groupId) {
      await this.changeGroups('PUT', '/api/group-members', { agent_id: a.agent_id, group_id: groupId || null });
    },

    levelName(m) {
      if (m.scope === 'shared') return 'group';
      if (m.scope === 'agent') return 'private';
      return m.scope + ': ' + m.scope_id;
    },

    /** Where a memory can be moved: private, its whole group, or one of the group's projects. */
    movesFor(m) {
      if (m.memory_class !== 'long_term') return [];
      const groupId = m.group_id || this.groupAgents.find(a => a.agent_id === m.agent_id)?.group_id;
      const g = this.groups.find(x => x.id === groupId);
      if (!g) return [];
      return [
        { value: 'agent:', label: 'Only ' + m.agent_id },
        { value: 'shared:', label: 'Everyone in ' + g.name },
        ...g.projects.map(p => ({ value: 'project:' + p.name, label: 'Project ' + p.name })),
      ];
    },

    async moveMem(m, to) {
      const at = to.indexOf(':');
      const ok = await this.changeGroups('POST', '/api/memory/' + m.id + '/move', { scope: to.slice(0, at), project: to.slice(at + 1) });
      if (!ok) alert(this.groupError);
    },

    async restoreMem(m) {
      if (!confirm('Make this memory current again? What replaced it stays too.')) return;
      if (!(await this.changeGroups('POST', '/api/memory/' + m.id + '/restore'))) alert(this.groupError);
    },

    count(n, one, many) { return n + ' ' + (n === 1 ? one : many ?? one + 's'); },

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
