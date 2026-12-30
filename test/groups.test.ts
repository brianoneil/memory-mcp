// Share groups and projects: who sees what, over HTTP and MCP with a real local D1.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { migrate } from '../eval/lib.js';
import { runConsolidation } from '../src/consolidate.js';
import { renameProject } from '../src/groups.js';
import { applyProposal, listProposals, undoProposal } from '../src/proposals.js';
import { Env } from '../src/types.js';
import { clear, client, fakeAi, openDb } from './helpers.js';

let env: Env;
let dispose: () => Promise<void>;
const { http, call, newKey, newGroup, store, open, find } = client(() => env);
beforeAll(async () => {
  const opened = await openDb();
  dispose = opened.dispose;
  env = { DB: opened.db, API_KEY: 'admin-key', AI: fakeAi() };
});
afterAll(() => dispose());
beforeEach(async () => { await clear(env.DB); env.AI = fakeAi(); });

describe('levels: who can see a memory', () => {
  test('each kind of fact reaches exactly the right agents', async () => {
    const [team, other] = [await newGroup(), await newGroup('other')];
    const [ann, bob, eve, zed] = [await newKey('ann', team), await newKey('bob', team), await newKey('eve', other), await newKey('zed')];
    const apollo = await open(ann, 'git@github.com:acme/apollo.git');
    for (const about of ['user', 'project', 'agent']) await store(ann, `zebra ${about} fact`, { about, session: apollo });
    const sees = async (key: string, workspace?: string) =>
      (await find(key, 'zebra fact', { session: await open(key, workspace) })).map(s => s.split(' ')[1]).sort();

    expect(await sees(ann)).toEqual(['agent', 'user']);
    expect(await sees(ann, 'https://github.com/acme/apollo')).toEqual(['agent', 'project', 'user']);
    expect(await sees(bob)).toEqual(['user']);
    expect(await sees(bob, 'https://github.com/acme/apollo')).toEqual(['project', 'user']);
    expect(await sees(bob, '/code/gemini')).toEqual(['user']);
    for (const outsider of [eve, zed]) expect(await sees(outsider, 'https://github.com/acme/apollo')).toEqual([]);
    expect(await find('admin-key', 'zebra fact', { agent_id: 'zed', cross_agent: true })).toHaveLength(3);
  });

  test('an outsider who knows the ID or makes up a session still gets nothing', async () => {
    const [ann, eve] = [await newKey('ann', await newGroup()), await newKey('eve', await newGroup('other'))];
    const session = await open(ann, '/code/apollo');
    const facts = [await store(ann, 'zebra plan', { about: 'project', session }), await store(ann, 'zebra owner', { about: 'user' })];
    expect(await find(eve, 'zebra', { session })).toEqual([]);
    const mine = await store(eve, 'eve owns this');
    for (const { id } of facts) {
      for (const [tool, args] of [
        ['get_memory', { id }], ['update_memory', { id, summary: 'hacked' }], ['delete_memory', { id }],
        ['supersede_memory', { old_id: id, new_id: mine.id }], ['supersede_memory', { old_id: mine.id, new_id: id }],
        ['store_memory', { content: 'x', summary: 'x', about: 'user', supersedes: [id] }],
      ] as const) await expect(call(eve, tool, args), tool).rejects.toThrow(/not found/i);
    }
  });

  test('a project fact without a project is kept private and says how to fix it', async () => {
    const team = await newGroup();
    const [ann, bob] = [await newKey('ann', team), await newKey('bob', team)];
    for (const session of [undefined, 'made-up', 'e1f7a7ce-3c70-4a51-9d57-5a4f6f1b3d11', 'never-opened:abc123', await open(ann)]) {
      const r = await store(ann, `otter fact ${session}`, { about: 'project', session });
      expect(r).toMatchObject({ stored: true, seen_by: 'only you' });
      expect(r.note).toContain('start_session');
    }
    const { id } = await store(ann, 'otter plan', { about: 'project' });
    const session = await open(ann, '/code/otter');
    expect(await store(ann, 'otter plan', { about: 'project', session, supersedes: [id] })).toMatchObject({ stored: true, superseded: [id] });
    expect(await find(bob, 'otter', { session: await open(bob, '/code/otter') })).toEqual(['otter plan']);
  });

  test('in no group, everything is private and nothing is refused', async () => {
    const [ann, bob] = [await newKey('ann'), await newKey('bob')];
    const session = await open(ann, '/code/apollo');
    for (const about of ['user', 'project', 'agent']) {
      expect(await store(ann, `zebra ${about}`, { about, session })).toMatchObject({ stored: true, seen_by: 'only you' });
    }
    expect(await find(bob, 'zebra', { session: await open(bob, '/code/apollo') })).toEqual([]);
  });

  test('anyone in the group can retire a shared fact, but only its author can rewrite or delete it', async () => {
    const team = await newGroup();
    const [ann, bob] = [await newKey('ann', team), await newKey('bob', team)];
    const { id } = await store(ann, 'the office wifi is Heron', { about: 'user' });
    await expect(call(bob, 'update_memory', { id, content: 'lies' })).rejects.toThrow('Only the agent that wrote');
    await expect(call(bob, 'delete_memory', { id })).rejects.toThrow('Only the agent that wrote');
    const next = await store(bob, 'the office wifi is Egret', { about: 'user' });
    expect(next.similar[0].id).toBe(id);
    await call(bob, 'supersede_memory', { old_id: id, new_id: next.id });
    expect(await find(ann, 'office wifi')).toEqual(['the office wifi is Egret']);
    expect((await call(ann, 'get_memory', { id: next.id })).supersedes[0].id).toBe(id);
  });

  test('a private memory replaced by a group one stays private', async () => {
    const team = await newGroup();
    const [ann, bob] = [await newKey('ann', team), await newKey('bob', team)];
    const old = await store(ann, 'ann privately thinks the wifi is Heron');
    const { id } = await store(ann, 'the wifi is Heron', { about: 'user', supersedes: [old.id] });
    expect((await call(ann, 'get_memory', { id })).supersedes).toHaveLength(1);
    expect((await call(bob, 'get_memory', { id })).supersedes).toBeUndefined();
  });

  test('storing a replacement and deleting it does not erase someone else\'s fact', async () => {
    const team = await newGroup();
    const [ann, bob] = [await newKey('ann', team), await newKey('bob', team)];
    const { id } = await store(ann, 'zebra allergy', { about: 'user' });
    const first = await store(bob, 'x', { about: 'user', supersedes: [id] });
    const second = await store(bob, 'y', { about: 'user', supersedes: [first.id] });
    expect((await call(bob, 'delete_memory', { id: first.id })).current_again).toBeUndefined(); // 'y' still stands
    expect(await find(ann, 'zebra')).toEqual([]);
    await call(bob, 'delete_memory', { id: second.id });
    expect(await find(ann, 'zebra')).toEqual(['zebra allergy']);
  });

  test('a search that covered no project says so', async () => {
    const ann = await newKey('ann', await newGroup());
    const session = await open(ann, '/code/apollo');
    await store(ann, 'zebra fact', { about: 'project', session });
    expect(await call(ann, 'recall_memories', { query: 'zebra' })).toMatchObject({ project: null, note: expect.stringContaining('start_session') });
    expect((await call(ann, 'recall_memories', { query: 'quarterly budget', session }))).toMatchObject({ project: 'apollo', results: [] });
    expect((await call(ann, 'recall_memories', { query: 'quarterly budget', session })).note).toBeUndefined();
  });

  test('the same fact from two agents in a group is stored once', async () => {
    const team = await newGroup();
    const [ann, bob] = [await newKey('ann', team), await newKey('bob', team)];
    const { id } = await store(ann, 'no ternaries', { about: 'user' });
    expect(await store(bob, 'No ternaries', { about: 'user' })).toMatchObject({ id, stored: false, duplicate: true });
    expect((await store(bob, 'no ternaries', { about: 'agent' })).stored).toBe(true);
    // Another group's copy does not count, even in a project of the same name
    const eve = await newKey('eve', await newGroup('other'));
    expect((await store(eve, 'no ternaries', { about: 'user' })).stored).toBe(true);
    for (const key of [ann, eve]) {
      expect((await store(key, 'deploys on Friday', { about: 'project', session: await open(key, '/code/apollo') })).stored).toBe(true);
    }
  });

  test('a new fact is compared with every older one it could replace, not only those at its own level', async () => {
    const team = await newGroup();
    const [ann, bob] = [await newKey('ann', team), await newKey('bob', team)];
    const session = await open(ann, '/code/apollo');
    const mine = await store(ann, 'Sam lives in Boston');
    const project = await store(bob, 'Sam lives in Austin', { about: 'project', session });
    const hidden = await store(bob, 'Sam lives in Dallas');
    const similar = async (city: string, extra: object) =>
      ((await store(ann, `Sam lives in ${city}`, extra)).similar ?? []).map((s: any) => s.id);
    const wide = await similar('Denver', { about: 'user', session });
    expect(wide.sort()).toEqual([mine.id, project.id].sort());
    expect(wide).not.toContain(hidden.id);
    expect(await similar('Fresno', { about: 'agent', session })).toEqual([mine.id]);
  });

  test('a memory cannot be replaced by one that fewer agents, or different ones, can see', async () => {
    const ann = await newKey('ann', await newGroup());
    const [apollo, gemini] = [await open(ann, '/code/apollo'), await open(ann, '/code/gemini')];
    const wide = await store(ann, 'office wifi is Heron', { about: 'user' });
    const here = await store(ann, 'apollo runs on Node 20', { about: 'project', session: apollo });
    for (const extra of [{ about: 'agent' }, { about: 'project', session: apollo }]) {
      await expect(store(ann, 'office wifi is Egret', { ...extra, supersedes: [wide.id] })).rejects.toThrow('others would lose the fact');
    }
    await expect(store(ann, 'it runs on Node 22', { about: 'project', session: gemini, supersedes: [here.id] })).rejects.toThrow('others would lose the fact');
    const narrow = await store(ann, 'office wifi is Egret');
    await expect(call(ann, 'supersede_memory', { old_id: wide.id, new_id: narrow.id })).rejects.toThrow('others would lose the fact');
    // Wider is fine: this is how a project fact becomes a group one
    expect((await store(ann, 'everything runs on Node 22', { about: 'user', supersedes: [here.id] })).stored).toBe(true);
  });
});

describe('projects', () => {
  const projectOf = async (key: string, workspace: string) => (await call(key, 'start_session', { workspace })).project;

  test('every way of naming one repository is the same project', async () => {
    const ann = await newKey('ann', await newGroup());
    for (const workspace of [
      'git@github.com:acme/Memory-MCP.git', 'https://github.com/acme/memory-mcp', 'https://user:secret@github.com/acme/memory-mcp.git/',
      'ssh://git@github.com:22/acme/memory-mcp.git', 'git@github-work:acme/memory-mcp.git',
      '/Users/me/code/memory-mcp', '/Users/me/code/memory-mcp/.git', '/Users/me/code/memory-mcp/.claude/worktrees/dashboard',
      '/Users/me/.t3/worktrees/memory-mcp/t3-0ade9be9-f6a0aad5309b0f9e', 'C:\\code\\memory-mcp', 'memory-mcp',
    ]) expect(await projectOf(ann, workspace), workspace).toBe('memory-mcp');
    expect(JSON.stringify((await http('GET', '/api/groups')).json())).not.toContain('secret');
  });

  test('two repositories that share a name stay apart', async () => {
    const ann = await newKey('ann', await newGroup());
    expect(await projectOf(ann, 'git@github.com:acme/api.git')).toBe('api');
    expect(await projectOf(ann, 'git@github.com:globex/api.git')).toBe('globex-api');
    expect(await projectOf(ann, 'git@github.com:acme/api.git')).toBe('api');
    expect(await projectOf(ann, 'globex-work:globex/api.git')).toBe('globex-api');
    // The longer name can be taken too
    expect(await projectOf(ann, 'git@github.com:acme/initech-api.git')).toBe('initech-api');
    expect(await projectOf(ann, 'git@github.com:initech/api.git')).toBe('initech-api-2');
    expect(await projectOf(ann, '/code/проект-1')).toBe('проект-1');
    expect(await projectOf(ann, '/code/тест-1')).toBe('тест-1');
    const s = await open(ann, '/code/проект-1');
    expect(await store(ann, 'zebra', { about: 'project', session: s })).toMatchObject({ seen_by: 'every agent in your group, in this project' });
  });

  test('two repositories that share a name stay apart even when opened at the same moment', async () => {
    const team = await newGroup();
    const keys = await Promise.all(['ann', 'bob'].map(a => newKey(a, team)));
    const opened = await Promise.all(['acme', 'globex'].map((owner, i) => projectOf(keys[i]!, `git@github.com:${owner}/api.git`)));
    expect(new Set(opened).size).toBe(2);
  });

  test('a former name of one project cannot be given to another', async () => {
    const team = await newGroup();
    const ann = await newKey('ann', team);
    for (const w of ['/code/api', '/code/other']) await open(ann, w);
    const rename = (from: string, to: string) => http('POST', `/api/groups/${team}/rename-project`, { from, to });
    await rename('api', 'core');
    expect((await rename('other', 'api')).text).toContain('former name');
  });

  test('a memory saved while its project is being renamed is not lost', async () => {
    const team = await newGroup();
    const ann = await newKey('ann', team);
    const session = await open(ann, '/code/apolo');
    const real = env.DB;
    let renamed = false;
    env.DB = new Proxy(real, { get: (t, k) => k === 'batch'
      ? async (stmts: D1PreparedStatement[]) => {
        const out = await t.batch(stmts);
        // Right after store_memory has looked, and before it writes
        if (!renamed) { renamed = true; await renameProject(real, team, 'apolo', 'apollo'); }
        return out;
      }
      : (t as any)[k].bind(t) });
    try { await store(ann, 'zebra fact', { about: 'project', session }); } finally { env.DB = real; }
    expect(renamed).toBe(true);
    expect(await find(ann, 'zebra', { session: await open(ann, '/code/apollo') })).toEqual(['zebra fact']);
  });

  test('agents outside any group cannot find out about each other\'s projects', async () => {
    const [ann, eve] = [await newKey('ann'), await newKey('eve')];
    await open(ann, 'git@github.com:acme/launchpad.git');
    expect(await projectOf(eve, 'git@github.com:probe/launchpad.git')).toBe('launchpad');
  });

  test('a folder that says nothing about the project is not one', async () => {
    const ann = await newKey('ann', await newGroup());
    for (const workspace of ['t3-0ade9be9-f6a0aad5309b0f9e', '.git', '/', '~', '/Users/me', '/tmp', '???', 'no-project', 'C:\\Users\\me', '/Users/me/Downloads']) {
      const s = await call(ann, 'start_session', { workspace });
      expect(s, workspace).toMatchObject({ project: null, note: expect.stringContaining('git remote') });
      expect(s.session).toMatch(/^no-project:/);
    }
    expect((await http('GET', '/api/groups')).json().groups[0].projects).toEqual([]);
  });

  test('renaming and merging keeps open sessions, and copies held by other instances, working', async () => {
    const team = await newGroup();
    const [ann, bob] = [await newKey('ann', team), await newKey('bob', team)];
    const [old, kept] = [await open(ann, '/code/apolo'), await open(bob, '/code/apollo')];
    await store(ann, 'zebra from ann', { about: 'project', session: old });
    await store(bob, 'zebra from bob', { about: 'project', session: kept });
    expect(await find(ann, 'zebra', { session: old })).toEqual(['zebra from ann']);
    const rename = (from: string, to: string, merge = false) => http('POST', `/api/groups/${team}/rename-project`, { from, to, merge });
    expect((await rename('apolo', 'Apollo')).json()).toEqual({ name: 'apollo', needs_merge: true });
    expect(await find(bob, 'zebra', { session: kept })).toEqual(['zebra from bob']); // asked first, nothing changed
    expect((await rename('apolo', 'Apollo', true)).json()).toEqual({ name: 'apollo' });
    for (const [key, session] of [[ann, old], [bob, kept], [bob, await open(bob, '/code/apolo')]] as const) {
      expect((await find(key, 'zebra', { session })).sort()).toEqual(['zebra from ann', 'zebra from bob']);
      // Without a query nothing is looked up by keyword in the database, so this reads the copy in memory
      expect((await call(key, 'recall_memories', { session })).results).toHaveLength(2);
    }
    await store(ann, 'zebra after the merge', { about: 'project', session: old });
    expect(await find(bob, 'zebra after the merge', { session: kept })).toContain('zebra after the merge');
    await call(ann, 'update_working_state', { content: 'walrus', summary: 'walrus', session: old });
    expect((await call(bob, 'start_session', { workspace: '/code/apollo' })).also_working).toHaveLength(1);

    // And back to a name it had before
    expect((await rename('apollo', 'apolo')).json()).toEqual({ name: 'apolo' });
    expect(await find(bob, 'zebra', { session: kept })).toHaveLength(3);
    expect(await find(ann, 'walrus', { session: old })).toContain('walrus');
    expect((await call(bob, 'start_session', { workspace: '/code/apollo' })).also_working).toHaveLength(1);
    expect((await http('GET', '/api/groups')).json().groups[0].projects).toEqual([{ name: 'apolo', memories: 3, aliases: ['apollo'] }]);
    expect((await rename('missing', 'x')).status).toBe(400);
  });
});

describe('share groups in the dashboard', () => {
  const setGroup = (agent_id: string, group_id: string | null) => http('PUT', '/api/group-members', { agent_id, group_id });

  test('moving an agent between groups takes effect at once, and what it shared stays behind', async () => {
    const [team, other] = [await newGroup(), await newGroup('other')];
    const [ann, bob] = [await newKey('ann', team), await newKey('bob', team)];
    await store(ann, 'zebra crossing', { about: 'user' });
    expect(await find(ann, 'zebra')).toHaveLength(1);
    await setGroup('ann', other);
    expect(await find(ann, 'zebra')).toEqual([]);
    expect(await find(bob, 'zebra')).toHaveLength(1);
    await setGroup('ann', null);
    expect(await store(ann, 'quarterly budget spreadsheet', { about: 'user' })).toMatchObject({ seen_by: 'only you' });
    await setGroup('ann', team);
    expect(await find(ann, 'zebra')).toHaveLength(1);
    expect((await setGroup('ann', 'nope')).status).toBe(400);
  });

  test('what an agent was doing before it joined or left a group is not shown to the group', async () => {
    const [team, other] = [await newGroup(), await newGroup('other')];
    const [ann, bob, eve] = [await newKey('ann'), await newKey('bob', team), await newKey('eve', other)];
    const session = await open(ann, '/code/apollo');
    const doing = (summary: string) => call(ann, 'update_working_state', { session, summary, content: summary });
    const seenBy = async (key: string) => (await call(key, 'start_session', { workspace: '/code/apollo' })).also_working?.map((w: any) => w.summary) ?? [];
    await doing('negotiating my resignation');
    await setGroup('ann', team);
    expect(await seenBy(bob)).toEqual([]);
    await doing('fixing login');
    expect(await seenBy(bob)).toEqual(['fixing login']);
    await setGroup('ann', other);
    expect([await seenBy(bob), await seenBy(eve)]).toEqual([[], []]);
  });

  test('an outdated memory can be restored', async () => {
    const ann = await newKey('ann');
    const { id } = await store(ann, 'zebra fact');
    const restore = async () => (await http('POST', `/api/memory/${id}/restore`)).status;
    expect(await restore()).toBe(400);
    await store(ann, 'x', { supersedes: [id] });
    expect(await find(ann, 'zebra')).not.toContain('zebra fact');
    expect(await restore()).toBe(200);
    expect(await find(ann, 'zebra')).toContain('zebra fact');
  });

  test('a second key does not move an agent out of its group', async () => {
    const [team, other] = [await newGroup(), await newGroup('other')];
    await newKey('ann', team);
    await newKey('ann', other);
    expect((await http('GET', '/api/groups')).json().agents).toEqual([{ agent_id: 'ann', group_id: team }]);
  });

  test('groups need distinct names, and only an empty one can be deleted', async () => {
    const team = await newGroup();
    expect((await http('POST', '/api/groups', { name: 'TEAM' })).status).toBe(400);
    expect((await http('POST', '/api/groups', { name: ' ' })).status).toBe(400);
    expect((await http('PATCH', `/api/groups/${team}`, { name: 'Crew' })).json().name).toBe('Crew');
    const ann = await newKey('ann', team);
    await open(ann, '/code/apollo');
    const { id } = await store(ann, 'zebra', { about: 'user' });
    const remove = async () => (await http('DELETE', `/api/groups/${team}`)).status;
    expect(await remove()).toBe(400);
    await setGroup('ann', null);
    expect(await remove()).toBe(400); // still holds a memory
    await http('DELETE', `/api/memory/${id}`);
    expect(await remove()).toBe(200);
    for (const table of ['projects', 'project_aliases']) {
      expect((await env.DB.prepare(`SELECT * FROM ${table}`).all()).results).toEqual([]);
    }
  });

  test('a memory can be moved between private, project and group', async () => {
    const team = await newGroup();
    const [ann, bob] = [await newKey('ann', team), await newKey('bob', team)];
    const session = await open(bob, '/code/apollo');
    const { id } = await store(ann, 'zebra fact');
    const move = (body: object) => http('POST', `/api/memory/${id}/move`, body);
    const seen = async () => [(await find(bob, 'zebra')).length, (await find(bob, 'zebra', { session })).length];
    expect(await seen()).toEqual([0, 0]);
    await move({ scope: 'project', project: 'apollo' });
    expect(await seen()).toEqual([0, 1]);
    await move({ scope: 'shared' });
    expect(await seen()).toEqual([1, 1]);
    await move({ scope: 'agent' });
    expect(await seen()).toEqual([0, 0]);
    // Narrowing a replacement brings back what the others would otherwise lose
    await move({ scope: 'shared' });
    await store(bob, 'x', { about: 'user', supersedes: [id] });
    const x = (await http('GET', '/api/memories')).json().find((m: any) => m.summary === 'x');
    expect(await find(ann, 'zebra')).toEqual(['x']);
    await http('POST', `/api/memory/${x.id}/move`, { scope: 'agent' });
    expect(await find(ann, 'zebra')).toEqual(['zebra fact']);
    expect((await move({ scope: 'project', project: 'missing' })).status).toBe(400);
    expect((await move({ scope: 'session' })).status).toBe(400);
    const loner = await store(await newKey('zed'), 'alone');
    expect((await http('POST', `/api/memory/${loner.id}/move`, { scope: 'shared' })).status).toBe(400);
  });
});

test('a new session reuses the copy of the memories already in RAM, and sees only its own working state', async () => {
  const real = env.DB;
  let fullLoads = 0;
  // Copies are kept per database object, so this one starts with none
  env.DB = new Proxy(real, { get: (t, k) => k === 'prepare'
    ? (sql: string) => { if (sql.includes('e.fact FROM memories m LEFT JOIN')) fullLoads++; return t.prepare(sql); }
    : (t as any)[k].bind(t) });
  try {
    const ann = await newKey('ann', await newGroup());
    const [s1, s2] = [await open(ann, '/code/apollo'), await open(ann, '/code/apollo')];
    await call(ann, 'update_working_state', { session: s1, content: 'zebra migration', summary: 'zebra migration' });
    expect(await find(ann, 'zebra migration', { session: s1 })).toEqual(['zebra migration']);
    expect(await find(ann, 'zebra migration', { session: s2 })).toEqual([]);
    expect(await find(ann, 'zebra migration', { session: await open(ann, '/code/apollo') })).toEqual([]);
    expect(fullLoads).toBe(1);
  } finally { env.DB = real; }
});

test('agents opening the same new project at once agree on it', async () => {
  const team = await newGroup();
  const keys = await Promise.all(['ann', 'bob', 'cat', 'dan'].map(a => newKey(a, team)));
  const seen = await Promise.all(keys.map(k => call(k, 'start_session', { workspace: 'git@github.com:acme/api.git' })));
  expect(new Set(seen.map(s => s.project))).toEqual(new Set(['api']));
  expect((await http('GET', '/api/groups')).json().groups[0].projects).toHaveLength(1);
});

describe('consolidation', () => {
  const duplicates = () => fakeAi(() => 'duplicate', { content: 'dark mode, merged', summary: 'dark mode, merged' });

  test('merges what different agents of one group wrote at one level, and nothing else', async () => {
    const [team, other] = [await newGroup(), await newGroup('other')];
    const [ann, bob, eve] = [await newKey('ann', team), await newKey('bob', team), await newKey('eve', other)];
    for (const [key, about] of [[ann, 'user'], [bob, 'user'], [eve, 'user'], [ann, 'agent'], [bob, 'agent']] as const) {
      await store(key, `the user prefers dark mode, says ${key === ann ? 'ann' : key === bob ? 'bob' : 'eve'}`, { about });
    }
    // Notes kept under one session ID by two agents, from before groups
    await env.DB.prepare(`INSERT INTO memories (id, agent_id, content, summary, created_at, updated_at, scope, scope_id, group_id)
      VALUES ('n1', 'ann', 'the user prefers dark mode', 'the user prefers dark mode', 1, 1, 'session', 's1', ?1),
             ('n2', 'bob', 'the user prefers dark mode', 'the user prefers dark mode', 1, 1, 'session', 's1', ?1)`).bind(team).run();
    expect(await runConsolidation(env.DB, duplicates(), 'bob', 'agent', true)).toMatchObject({ memories_reviewed: 4, pairs_judged: 1 });
    expect(await runConsolidation(env.DB, duplicates(), null, 'manual')).toMatchObject({ memories_reviewed: 7, pairs_judged: 1 });
    const [p] = await listProposals(env.DB, 'pending', null);
    expect(await applyProposal(env.DB, p!.id)).toMatchObject({ ok: true });
    expect(await find(ann, 'dark mode merged')).toContain('dark mode, merged');
    expect(await find(eve, 'dark mode')).toEqual(['the user prefers dark mode, says eve']);
    expect((await undoProposal(env.DB, p!.id)).ok).toBe(true);
    expect(await find(bob, 'dark mode', { include_history: true })).toContain('the user prefers dark mode, says ann');
  });

  test('a suggestion follows its project through renames, and is dropped if a memory moves', async () => {
    const team = await newGroup();
    const [ann, bob] = [await newKey('ann', team), await newKey('bob', team)];
    const session = await open(ann, '/code/apolo');
    const { id } = await store(ann, 'dark mode, says ann', { about: 'project', session });
    await store(bob, 'dark mode, says bob', { about: 'project', session });
    const suggest = async () => {
      await runConsolidation(env.DB, duplicates(), null, 'manual');
      return (await listProposals(env.DB, 'pending', null))[0]!.id;
    };
    const p = await suggest();
    await renameProject(env.DB, team, 'apolo', 'apollo');
    expect(await applyProposal(env.DB, p)).toMatchObject({ ok: true });
    expect(await find(bob, 'dark mode', { session: await open(bob, '/code/apollo') })).toEqual(['dark mode, merged']);
    await renameProject(env.DB, team, 'apollo', 'artemis');
    expect((await undoProposal(env.DB, p)).ok).toBe(true);
    expect(await find(bob, 'dark mode', { session: await open(bob, '/code/artemis') })).toHaveLength(2);

    await env.DB.prepare(`DELETE FROM consolidation_proposals`).run();
    const next = await suggest();
    await http('POST', `/api/memory/${id}/move`, { scope: 'agent' });
    expect(await applyProposal(env.DB, next)).toMatchObject({ ok: false });
  });
});

test('the admin key acts with the group of the agent it names', async () => {
  await newKey('ann', await newGroup());
  await store('admin-key', 'zebra', { agent_id: 'ann', about: 'user' });
  expect(await find(await newKey('bob', (await http('GET', '/api/groups')).json().groups[0].id), 'zebra')).toEqual(['zebra']);
});

test('a revoked key cannot open a project on an instance that remembers it', async () => {
  const ann = await newKey('ann', await newGroup());
  await find(ann, 'warm');
  await env.DB.prepare(`UPDATE agent_keys SET revoked_at = 1`).run();
  await expect(open(ann, '/code/apollo')).rejects.toThrow();
  await new Promise(done => setTimeout(done, 200)); // for anything started before the key was checked
  expect((await env.DB.prepare(`SELECT * FROM projects`).all()).results).toEqual([]);
});

test('upgrading keeps everything readable by whoever could read it, also when the old code is still running', async () => {
  const { db, dispose: close } = await openDb('0008');
  const mine = env;
  try {
    const key = (id: string, agent: string, share: number, revoked: number | null) => db.prepare(
      `INSERT INTO agent_keys (id, agent_id, key_hash, can_share, created_at, revoked_at) VALUES (?, ?, ?, ?, 1, ?)`).bind(id, agent, id, share, revoked);
    const memory = (id: string, agent: string, scope: string, scopeId: string) => db.prepare(
      `INSERT INTO memories (id, agent_id, content, summary, created_at, updated_at, scope, scope_id) VALUES (?, ?, ?, ?, 1, 1, ?, ?)`)
      .bind(id, agent, `zebra ${id}`, `zebra ${id}`, scope, scopeId);
    await db.batch([key('1', 'ann', 1, null), key('2', 'ann', 1, null), key('3', 'bob', 0, null), key('5', 'gone', 1, 1),
      memory('s', 'ann', 'shared', ''), memory('p', 'ann', 'project', 'My Org/Apollo'), memory('a', 'ann', 'agent', ''), memory('d', 'dan', 'shared', '')]);
    await migrate(db, '9999', '0009');
    // Statements the old worker would still run between the migration and the deploy, or after a rollback
    await db.batch([memory('late', 'ann', 'shared', ''), memory('late-p', 'ann', 'project', 'late'), memory('late-a', 'ann', 'agent', '')]);

    env = { ...env, DB: db };
    const members = (await http('GET', '/api/groups')).json().groups[0];
    expect(members.agents).toEqual(['ann', 'bob', 'dan']);
    expect(members.projects.map((p: any) => p.name)).toEqual(['late', 'my-org-apollo']);
    const reads = async (agent_id: string, workspace?: string) => {
      const { session } = await call('admin-key', 'start_session', { agent_id, workspace });
      return (await call('admin-key', 'recall_memories', { agent_id, session, query: 'zebra', limit: 50 })).results.map((m: any) => m.id).sort();
    };
    expect(await reads('bob')).toEqual(['d', 'late', 's']);
    expect(await reads('bob', 'my-org-apollo')).toEqual(['d', 'late', 'p', 's']);
    expect(await reads('ann', 'late')).toEqual(['a', 'd', 'late', 'late-a', 'late-p', 's']);
  } finally { env = mine; await close(); }
});
