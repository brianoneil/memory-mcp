// The browser approval flow an MCP client uses when it has no key yet.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import worker from '../src/index.js';
import { Env } from '../src/types.js';
import { clear, fakeAi, openDb } from './helpers.js';

let env: Env;
let dispose: () => Promise<void>;
beforeAll(async () => {
  const opened = await openDb();
  dispose = opened.dispose;
  env = { DB: opened.db, API_KEY: 'admin-key', AI: fakeAi() };
});
afterAll(() => dispose());
beforeEach(async () => {
  await clear(env.DB);
  env.AI = fakeAi();
});

async function request(
  method: string,
  path: string,
  opts: { body?: string; token?: string | null; contentType?: string } = {}
): Promise<{ status: number; text: string; headers: Headers; json: () => any }> {
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext;
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['Content-Type'] = opts.contentType ?? 'application/json';
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  const res = await worker.fetch!(
    new Request(`http://test${path}`, { method, headers, body: opts.body }),
    env,
    ctx
  );
  const text = await res.text();
  await Promise.all(pending);
  return {
    status: res.status,
    text,
    headers: res.headers,
    json: () => JSON.parse(text.startsWith('event:') ? text.match(/^data: (.*)$/m)![1]! : text),
  };
}

const admin = (method: string, path: string, body?: unknown) =>
  request(method, path, { body: body === undefined ? undefined : JSON.stringify(body), token: 'admin-key' });

const verifier = 'a'.repeat(48);
const redirect = 'http://localhost:33418/callback';
let challenge = '';

const params = (clientId: string) =>
  new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirect,
    state: 'state-123',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    resource: 'http://test/mcp',
  });

async function register(name = 'Claude Code', uri = redirect): Promise<string> {
  const r = await request('POST', '/register', {
    body: JSON.stringify({ client_name: name, redirect_uris: [uri], token_endpoint_auth_method: 'none' }),
  });
  expect(r.status).toBe(201);
  return r.json().client_id;
}

async function approve(clientId: string, adminKey = 'admin-key', agentId = 'claude-code', groupId = ''): Promise<string> {
  const form = params(clientId);
  form.set('agent_id', agentId);
  form.set('admin_key', adminKey);
  form.set('group_id', groupId);
  const r = await request('POST', '/authorize', {
    body: form.toString(),
    contentType: 'application/x-www-form-urlencoded',
  });
  expect(r.status).toBe(302);
  expect(r.headers.get('location')).toBeTruthy();
  return new URL(r.headers.get('location')!).searchParams.get('code')!;
}

async function exchange(code: string, clientId: string, v = verifier): Promise<{ status: number; json: () => any }> {
  const form = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    code_verifier: v,
    redirect_uri: redirect,
    client_id: clientId,
  });
  return request('POST', '/token', { body: form.toString(), contentType: 'application/x-www-form-urlencoded' });
}

async function refresh(refreshToken: string, clientId: string) {
  const form = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId });
  return request('POST', '/token', { body: form.toString(), contentType: 'application/x-www-form-urlencoded' });
}

const mcp = (token: string, method: string, args: object = {}) =>
  request('POST', '/mcp', {
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: method, arguments: args } }),
    token,
  });

beforeAll(async () => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  challenge = Buffer.from(digest).toString('base64url');
});

describe('discovery', () => {
  test('advertises the resource and authorization server', async () => {
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const r = await request('GET', path);
      expect(r.status).toBe(200);
      expect(r.json()).toMatchObject({
        resource: 'http://test/mcp',
        authorization_servers: ['http://test'],
      });
    }
    const as = await request('GET', '/.well-known/oauth-authorization-server');
    expect(as.status).toBe(200);
    expect(as.json()).toMatchObject({
      issuer: 'http://test',
      authorization_endpoint: 'http://test/authorize',
      token_endpoint: 'http://test/token',
      registration_endpoint: 'http://test/register',
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
    });
  });

  test('an unauthenticated MCP call points at the metadata', async () => {
    const r = await request('POST', '/mcp', { body: '{}' });
    expect(r.status).toBe(401);
    expect(r.headers.get('WWW-Authenticate')).toContain(
      'resource_metadata="http://test/.well-known/oauth-protected-resource/mcp"'
    );
  });
});

describe('registration', () => {
  test('only https and loopback redirects are accepted', async () => {
    const bad = await request('POST', '/register', {
      body: JSON.stringify({ redirect_uris: ['http://evil.example/callback'] }),
    });
    expect(bad.status).toBe(400);

    const loopback = await request('POST', '/register', {
      body: JSON.stringify({ client_name: 'Test', redirect_uris: ['http://127.0.0.1:5555/cb'] }),
    });
    expect(loopback.status).toBe(201);
    expect(loopback.json()).toMatchObject({
      redirect_uris: ['http://127.0.0.1:5555/cb'],
      token_endpoint_auth_method: 'none',
      response_types: ['code'],
    });
  });
});

describe('authorization', () => {
  test('the approval page names the client and redirect origin', async () => {
    const clientId = await register();
    const r = await request('GET', `/authorize?${params(clientId).toString()}`);
    expect(r.status).toBe(200);
    expect(r.text).toContain('Connect Claude Code');
    expect(r.text).toContain('http://localhost:33418');
    expect(r.text).toContain('Agent keys');
  });

  test('unknown clients and unregistered redirects are refused without redirecting', async () => {
    const unknown = await request('GET', `/authorize?${params('mcpc_nope').toString()}`);
    expect(unknown.status).toBe(400);
    expect(unknown.headers.get('location')).toBeNull();

    const clientId = await register();
    const wrong = params(clientId);
    wrong.set('redirect_uri', 'http://localhost:1/other');
    const r = await request('GET', `/authorize?${wrong.toString()}`);
    expect(r.status).toBe(400);
  });

  test('a wrong admin key does not issue a code', async () => {
    const clientId = await register();
    const form = params(clientId);
    form.set('agent_id', 'claude-code');
    form.set('admin_key', 'wrong');
    const r = await request('POST', '/authorize', {
      body: form.toString(),
      contentType: 'application/x-www-form-urlencoded',
    });
    expect(r.status).toBe(401);
    expect(r.headers.get('location')).toBeNull();
    expect(r.text).toContain('not right');
  });

  test('approval redirects back with a code and the state', async () => {
    const clientId = await register();
    const r = await request('POST', '/authorize', {
      body: (() => {
        const form = params(clientId);
        form.set('agent_id', 'claude-code');
        form.set('admin_key', 'admin-key');
        return form.toString();
      })(),
      contentType: 'application/x-www-form-urlencoded',
    });
    expect(r.status).toBe(302);
    const location = new URL(r.headers.get('location')!);
    expect(location.origin + location.pathname).toBe(redirect);
    expect(location.searchParams.get('state')).toBe('state-123');
    expect(location.searchParams.get('iss')).toBe('http://test');
    expect(location.searchParams.get('code')).toMatch(/^mcode_/);
  });
});

describe('tokens', () => {
  test('a code buys an access token and a refresh token, once', async () => {
    const clientId = await register();
    const code = await approve(clientId);

    const badVerifier = await exchange(code, clientId, 'b'.repeat(48));
    expect(badVerifier.status).toBe(400);
    expect(badVerifier.json().error).toBe('invalid_grant');

    const r = await exchange(code, clientId);
    expect(r.status).toBe(200);
    const tokens = r.json();
    expect(tokens).toMatchObject({ token_type: 'Bearer', expires_in: 3600 });
    expect(tokens.access_token).toMatch(/^mat_/);
    expect(tokens.refresh_token).toMatch(/^mrt_/);

    const replay = await exchange(code, clientId);
    expect(replay.status).toBe(400);
  });

  test('the access token works on MCP and belongs to the approved agent', async () => {
    const clientId = await register();
    const tokens = (await exchange(await approve(clientId), clientId)).json();

    const stored = await mcp(tokens.access_token, 'store_memory', {
      about: 'agent',
      content: 'OAuth tokens work',
      summary: 'OAuth tokens work',
    });
    expect(stored.status).toBe(200);
    expect(JSON.parse(stored.json().result.content[0].text).stored).toBe(true);

    const listed = await admin('GET', '/api/memories?agent_id=claude-code');
    expect(listed.json().map((m: any) => m.summary)).toContain('OAuth tokens work');
  });

  test('refresh issues a fresh access token and keeps the refresh token', async () => {
    const clientId = await register();
    const first = (await exchange(await approve(clientId), clientId)).json();

    const r = await refresh(first.refresh_token, clientId);
    expect(r.status).toBe(200);
    const next = r.json();
    expect(next.access_token).not.toBe(first.access_token);
    expect(next.refresh_token).toBe(first.refresh_token);

    const stored = await mcp(next.access_token, 'store_memory', { about: 'agent', content: 'refreshed', summary: 'refreshed' });
    expect(stored.status).toBe(200);

    const again = await refresh(first.refresh_token, clientId);
    expect(again.status).toBe(200);
  });

  test('the refresh token is not a bearer token', async () => {
    const clientId = await register();
    const tokens = (await exchange(await approve(clientId), clientId)).json();
    const r = await mcp(tokens.refresh_token, 'store_memory', { about: 'agent', content: 'nope', summary: 'nope' });
    expect(r.status).toBe(401);
  });

  test('revoking the agent key stops the access token and the refresh', async () => {
    const clientId = await register('Claude Code');
    const tokens = (await exchange(await approve(clientId), clientId)).json();

    const keys = (await admin('GET', '/api/keys')).json();
    const row = keys.find((k: any) => k.kind === 'oauth' && k.agent_id === 'claude-code');
    expect(row).toMatchObject({ client_name: 'Claude Code' });

    await admin('DELETE', `/api/keys/${row.id}`);
    expect((await mcp(tokens.access_token, 'store_memory', { about: 'agent', content: 'no', summary: 'no' })).status).toBe(401);
    expect((await refresh(tokens.refresh_token, clientId)).status).toBe(400);
  });

  test('a refresh token cannot be used with another client', async () => {
    const clientId = await register();
    const tokens = (await exchange(await approve(clientId), clientId)).json();
    const other = await register('Other app');
    expect((await refresh(tokens.refresh_token, other)).status).toBe(400);
  });
});

test('the approval page offers the share groups, and the agent joins the chosen one', async () => {
  const { id } = (await admin('POST', '/api/groups', { name: 'My <agents>' })).json();
  const clientId = await register();
  const page = await request('GET', `/authorize?${params(clientId)}`);
  expect(page.text).toContain(`<option value="${id}" selected>My &lt;agents&gt;</option>`);
  await exchange(await approve(clientId, 'admin-key', 'claude-code', id), clientId);
  await exchange(await approve(clientId, 'admin-key', 'loner', 'no-such-group'), clientId);
  // Deleted while the code was on its way: the agent still gets in, just without a group
  const { id: gone } = (await admin('POST', '/api/groups', { name: 'short-lived' })).json();
  const code = await approve(clientId, 'admin-key', 'late', gone);
  await admin('DELETE', `/api/groups/${gone}`);
  expect((await exchange(code, clientId)).status).toBe(200);
  await admin('DELETE', `/api/keys/${(await admin('GET', '/api/keys')).json().find((k: any) => k.agent_id === 'late').id}`);
  expect((await admin('GET', '/api/groups')).json().agents).toEqual([{ agent_id: 'claude-code', group_id: id }, { agent_id: 'loner', group_id: null }]);
});
