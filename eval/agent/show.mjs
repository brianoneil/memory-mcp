// Prints saved conversations that mention some text: node eval/agent/show.mjs "message queue"
import { readFileSync, readdirSync, statSync } from 'node:fs';
const dir = 'eval/.cache/agent/';
const cut = (s, n) => s.length > n ? s.slice(0, n) + '…' : s;
for (const f of readdirSync(dir).sort((a, b) => statSync(dir + a).mtimeMs - statSync(dir + b).mtimeMs)) {
  const r = JSON.parse(readFileSync(dir + f, 'utf8'));
  if (!r.sessions || !JSON.stringify(r.sessions.concat(r.probes).map(c => c.turns.map(t => t.user))).includes(process.argv[2])) continue;
  console.log(`\n══ ${r.about ?? f.slice(0, 8)}`);
  for (const m of r.stored) console.log(`stored (${m.memory_class}, importance ${m.importance}${m.superseded_by ? ', superseded' : ''}): ${m.summary}`);
  for (const [i, c] of [...r.sessions, ...r.probes].entries()) {
    console.log(i < r.sessions.length ? '─ conversation' : '─ later question');
    for (const t of c.turns) {
      console.log(`USER  ${cut(t.user, 200)}`);
      for (const k of t.calls) console.log(`   ${k.tool} ${cut(JSON.stringify(k.input), 300)} → ${cut(k.result, 160)}`);
      console.log(`AGENT ${cut(t.reply.replace(/\n+/g, ' / '), 240)}`);
    }
  }
}
