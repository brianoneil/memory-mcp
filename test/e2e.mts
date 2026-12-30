// End-to-end check of a running server with the real AI models. Uses throwaway agents and deletes them afterwards.
//   npx tsx test/e2e.mts https://your-worker.workers.dev path/to/admin-key-file [--keep]
import { readFileSync } from 'node:fs';

const [base, keyFile, keep] = process.argv.slice(2);
if (!base || !keyFile) throw new Error('usage: e2e.mts <url> <admin key file> [--keep]');
const admin = readFileSync(keyFile, 'utf8').trim();
const run = Date.now().toString(36);
const [ANN, BOB] = [`e2e-ann-${run}`, `e2e-bob-${run}`];
const project = `e2e-project-${run}`;

let failed = 0;
const check = (label: string, ok: boolean, got?: unknown) => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${ok ? '' : ` — got ${JSON.stringify(got)}`}`);
};
async function rest(method: string, path: string, body?: unknown, key = admin) {
  const r = await fetch(base + path, {
    method, headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, data: (await r.json()) as any };
}
const times: Record<string, number[]> = {};
async function call(key: string, name: string, args: object = {}): Promise<any> {
  const t = performance.now();
  const r = await fetch(`${base}/mcp`, {
    method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const text = await r.text();
  (times[name] ??= []).push(performance.now() - t);
  const reply = JSON.parse(text.match(/^data: (.*)$/m)?.[1] ?? text);
  return JSON.parse(reply.result.content[0].text);
}
const store = (key: string, content: string, extra: object = {}) =>
  call(key, 'store_memory', { content, summary: content, about: 'agent', source: 'user_stated', ...extra });
const ask = async (key: string, query: string, extra: object = {}): Promise<string[]> =>
  (await call(key, 'recall_memories', { query, limit: 5, ...extra })).results.map((m: any) => m.summary);

/** Full vectors are made in the background after each save. Returns the metrics. */
async function vectorsReady() {
  for (let i = 0; ; i++) {
    const m = (await rest('GET', '/api/metrics?days=1')).data;
    if (m.memories.awaiting_vectors === 0 || i === 15) return m;
    await new Promise(done => setTimeout(done, 1000));
  }
}

const EVE = `e2e-eve-${run}`;
const group = (await rest('POST', '/api/groups', { name: `e2e-${run}` })).data;
const annKey = (await rest('POST', '/api/keys', { agent_id: ANN, group_id: group.id })).data;
const bobKey = (await rest('POST', '/api/keys', { agent_id: BOB, group_id: group.id })).data;
const eveKey = (await rest('POST', '/api/keys', { agent_id: EVE })).data;
const [ann, bob, eve] = [annKey.key, bobKey.key, eveKey.key];
const open = async (key: string, workspace?: string): Promise<string> => (await call(key, 'start_session', { workspace })).session;
try {
  // Importance: trivia must be findable among critical memories
  await store(ann, 'Robin prefers dark mode in every app.', { importance: 1, tags: ['ui'] });
  await store(ann, 'Robin is severely allergic to peanuts.', { importance: 5, tags: ['health'] });
  await store(ann, 'The checkout-flow test is flaky because of the webhook simulator.', { importance: 2 });
  await store(ann, 'Production deploys need approval from the platform team.', { importance: 5 });
  await store(ann, 'Customer emails must be masked in logs.', { importance: 4 });
  check('searchable at once', (await ask(ann, 'who has to approve production deploys?'))[0]?.includes('platform team') ?? false);
  await vectorsReady();
  check('level 1 answer beats level 5 distractors', (await ask(ann, 'what theme does Robin like?'))[0]?.includes('dark mode') ?? false);
  const vague = await call(ann, 'recall_memories', { query: 'what theme do they like?' });
  check('a vague question still puts it first', [...vague.results, ...(vague.weak_matches ?? [])][0]?.summary.includes('dark mode') ?? false, vague);
  check('paraphrase', (await ask(ann, 'any food I should avoid ordering for Robin?'))[0]?.includes('peanuts') ?? false);
  check('hyphenated keyword', (await ask(ann, 'checkout-flow'))[0]?.includes('flaky') ?? false);
  await store(ann, 'Robin had a good time on holiday.', { exchange: 'Ann: How was Lisbon?\nRobin: Lovely! We rode the number 28 tram and ate custard tarts by the river.' });
  await vectorsReady();
  const trip = await ask(ann, 'which city did Robin go to on holiday, and what did they eat there?');
  check('found by the words it came from', trip[0]?.includes('holiday') ?? false, trip);
  const near = await call(ann, 'recall_memories', { query: 'what food is dangerous?' });
  check('allergy is never silently missed', [...near.results, ...(near.weak_matches ?? [])].some((m: any) => m.summary.includes('peanuts')), near);
  const unknown = await ask(ann, 'terraform state bucket');
  check('unknown topic returns nothing', unknown.length === 0, unknown);

  // Visibility
  const [annHere, bobHere] = [await open(ann, `git@github.com:e2e/${project}.git`), await open(bob, `/code/${project}/.claude/worktrees/x`)];
  await store(ann, 'The office is closed on Fridays in August.', { about: 'user', importance: 4 });
  await store(ann, 'This project targets Node 22.', { about: 'project', session: annHere, importance: 4 });
  check('user fact: the group sees it', (await ask(bob, 'when is the office closed')).length === 1);
  check('user fact: hidden outside the group', (await ask(eve, 'when is the office closed')).length === 0);
  check('project fact: hidden without the project', (await ask(bob, 'which node version')).length === 0);
  check('project fact: visible inside it, from a worktree too', (await ask(bob, 'which node version', { session: bobHere })).length === 1);
  check('project fact: a borrowed session does not let outsiders in', (await ask(eve, 'which node version', { session: annHere })).length === 0);
  check('private: hidden from the group', (await ask(bob, 'peanut allergy')).length === 0);
  check('no group: stored, but private', (await store(eve, 'Eve likes chess.', { about: 'user' })).seen_by === 'only you');

  // Facts that change
  const boston = await store(ann, 'Robin lives in Boston.', { importance: 4 });
  const denver = await store(ann, 'Robin moved to Denver.', { importance: 4 });
  check('changed fact is flagged on store', denver.similar?.some((s: any) => s.id === boston.id) ?? false, denver);
  await call(ann, 'supersede_memory', { old_id: boston.id, new_id: denver.id });
  const home = await ask(ann, 'where does Robin live?');
  check('only the current fact is recalled', home[0]?.includes('Denver') === true && !home.some(h => h.includes('Boston')), home);
  check('exact duplicate is refused', (await store(ann, 'Robin moved to Denver.')).duplicate === true);

  // Working state and session start
  await call(ann, 'update_working_state', { session: annHere, content: 'Halfway through fixing the invoice bug', summary: 'Fixing invoice bug' });
  await call(ann, 'update_working_state', { session: await open(ann, `/code/${project}`), content: 'Drafting release notes', summary: 'Release notes' });
  const s = await call(ann, 'start_session', { workspace: `/code/${project}`, task: 'Ship a release to production' });
  check('session start: both working states', s.working_state.length === 2, s.working_state);
  const peer = await call(bob, 'start_session', { workspace: `/code/${project}` });
  check('session start: others see what is being worked on', peer.also_working?.length === 2, peer.also_working);
  const notes = await call(bob, 'get_memory', { id: peer.also_working?.find((w: any) => w.summary === 'Fixing invoice bug')?.id, session: peer.session });
  check('another agent can open the full notes', notes.content === 'Halfway through fixing the invoice bug', notes);

  // Conversations that are already running
  await store(ann, 'The API is frozen until the audit is over.', { about: 'project', session: annHere, importance: 5 });
  const told = await call(bob, 'recall_memories', { query: 'custard tart recipe', session: peer.session });
  check('a running conversation hears of a new fact', told.new_since_you_started?.length === 1 && told.new_since_you_started[0].summary.includes('frozen'), told);
  await new Promise(done => setTimeout(done, 1000)); // noted after the reply
  check('and only once', !(await call(bob, 'recall_memories', { query: 'custard tart recipe', session: peer.session })).new_since_you_started);

  // Passwords and keys
  const key = 'pk_test_FAKE_9fQ2xLm7Tz41';
  check('a key is refused', (await store(ann, `The Paylane key is ${key}`)).error?.includes('Store where it is kept') ?? false);
  const quoted = await store(ann, 'The Paylane key is in 1Password.', { exchange: `Robin: it is ${key}, from 1Password` });
  check('a quoted key is removed', !JSON.stringify(await call(ann, 'get_memory', { id: quoted.id })).includes(key) && quoted.stored === true, quoted);
  check('session start: task-relevant memory', s.relevant.some((m: any) => m.summary.includes('approval')), s.relevant);
  check('session start: only important essentials', s.essentials.every((m: any) => m.importance >= 4) && s.essentials.length >= 3, s.essentials);

  // Consolidation with the real model
  await store(ann, 'Robin likes dark themes and has them on in all applications.', { importance: 2 });
  await store(ann, 'Standup is at 9:15 on Tuesdays.');
  await store(ann, 'Standup is at 10:30 on Tuesdays.');
  const before = (await rest('GET', `/api/memories?agent_id=${ANN}`)).data.length;
  const found = await call(ann, 'consolidate_memories');
  check('consolidation ran cleanly', found.status === 'completed' && found.ai_errors.length === 0, found.ai_errors);
  check('consolidation changed nothing by itself', (await rest('GET', `/api/memories?agent_id=${ANN}`)).data.length === before);
  const pending = (await rest('GET', `/api/proposals?agent_id=${ANN}`)).data;
  const merge = pending.find((p: any) => p.kind === 'merge' && p.originals.every((o: any) => /dark/.test(o.summary)));
  const conflict = pending.find((p: any) => p.kind === 'supersede' && p.originals.every((o: any) => /Standup/.test(o.summary)));
  check('found the duplicate', !!merge, pending.map((p: any) => [p.kind, p.summary]));
  check('found the contradiction', !!conflict, pending.map((p: any) => [p.kind, p.summary]));
  check('agent cannot approve', (await rest('POST', `/api/proposals/${merge?.id}/apply`, {}, ann)).status === 403);
  if (keep !== '--keep') {
    for (const p of [merge, conflict].filter(Boolean)) {
      check(`approve ${p.kind}`, (await rest('POST', `/api/proposals/${p.id}/apply`)).data.ok);
      check(`undo ${p.kind}`, (await rest('POST', `/api/proposals/${p.id}/undo`)).data.ok);
    }
    check('undo restored everything', (await rest('GET', `/api/memories?agent_id=${ANN}`)).data.length === before);
  }

  // Metrics
  const r = await call(ann, 'recall_memories', { query: 'who approves deploys' });
  await call(ann, 'get_memory', { id: r.results[0].id });
  await call(ann, 'recall_feedback', { recall_id: r.recall_id, helpful: true });
  await new Promise(done => setTimeout(done, 1500)); // metrics are written after the reply
  const m = await vectorsReady();
  check('metrics: searches, opens and feedback counted', m.recall.searches >= 10 && m.recall.opened_rate > 0 && m.recall.feedback_count >= 1, m.recall);
  check('every memory got its full-quality vector', m.memories.awaiting_vectors === 0, m.memories);
  check('metrics: writes counted', m.writes.stored >= 12 && m.writes.duplicates_blocked >= 1 && m.writes.similar_flagged >= 1, m.writes);
} finally {
  if (keep !== '--keep') {
    for (const agent of [ANN, BOB, EVE]) {
      for (const x of (await rest('GET', `/api/memories?agent_id=${agent}&limit=200`)).data) await rest('DELETE', `/api/memory/${x.id}`);
    }
    for (const k of [annKey, bobKey, eveKey]) await rest('DELETE', `/api/keys/${k.id}`);
    for (const agent_id of [ANN, BOB]) await rest('PUT', '/api/group-members', { agent_id, group_id: null });
    check('group removed', (await rest('DELETE', `/api/groups/${group.id}`)).status === 200);
    check('cleaned up', (await rest('GET', `/api/memories?agent_id=${ANN}`)).data.length === 0);
    check('revoked key stops working', (await rest('POST', '/mcp', {}, ann)).status === 401);
  }
}
console.log('\nround trip, ms:');
for (const [name, t] of Object.entries(times)) {
  t.sort((a, b) => a - b);
  console.log(`  ${name.padEnd(22)} n=${String(t.length).padEnd(3)} median ${Math.round(t[Math.floor(t.length / 2)]!)}  max ${Math.round(t.at(-1)!)}`);
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
