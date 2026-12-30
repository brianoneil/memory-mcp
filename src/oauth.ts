import { createOAuthKey, sha256 } from './auth.js';
import { Env } from './types.js';

/**
 * The smallest OAuth 2.1 authorization server that MCP clients need. Clients register themselves,
 * send the user to /authorize to approve with the admin key, and get a one-hour access token plus a
 * refresh token. The refresh token is an ordinary agent_keys row, so it appears in the dashboard's
 * Agent keys list and revoking it immediately stops refreshes and every access token it issued.
 */

const ACCESS_TOKEN_TTL = 60 * 60 * 1000;
const CODE_TTL = 5 * 60 * 1000;
const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, MCP-Protocol-Version',
  'Access-Control-Max-Age': '86400',
};

interface ClientRow {
  client_id: string;
  client_name: string;
  redirect_uris: string;
}

interface AuthorizeRequest {
  client: ClientRow;
  clientId: string;
  redirectUri: string;
  state: string | null;
  challenge: string;
  resource: string | null;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...CORS },
  });
}

function error(status: number, code: string, description?: string): Response {
  return json({ error: code, ...(description ? { error_description: description } : {}) }, status);
}

function random(prefix: string): string {
  return prefix + [...crypto.getRandomValues(new Uint8Array(24))].map(b => b.toString(16).padStart(2, '0')).join('');
}

function b64url(bytes: Uint8Array): string {
  let raw = '';
  for (const byte of bytes) raw += String.fromCharCode(byte);
  return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function s256(verifier: string): Promise<string> {
  return b64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))));
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

function addParams(url: string, params: Record<string, string | undefined>): string {
  const target = new URL(url);
  for (const [key, value] of Object.entries(params)) if (value !== undefined) target.searchParams.set(key, value);
  return target.toString();
}

function isAllowedRedirect(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    if (url.hash) return false;
    if (url.protocol === 'https:') return true;
    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

function slug(value: string): string {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'agent'
  );
}

async function adminKeyMatches(env: Env, candidate: string): Promise<boolean> {
  // Comparing hashes means the response time reveals nothing about the key
  return Boolean(env.API_KEY) && (await sha256(candidate)) === (await sha256(env.API_KEY));
}

/** RFC 9728 protected resource metadata and RFC 8414 authorization server metadata. */
export function handleWellKnown(pathname: string, origin: string): Response | null {
  const name = pathname.slice('/.well-known/'.length).replace(/\/mcp$/, '');
  if (name === 'oauth-protected-resource') {
    return json({
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      scopes_supported: ['offline_access'],
      bearer_methods_supported: ['header'],
      resource_name: 'Memory MCP',
    });
  }
  if (name === 'oauth-authorization-server') {
    return json({
      issuer: origin,
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/token`,
      registration_endpoint: `${origin}/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: ['offline_access'],
      authorization_response_iss_parameter_supported: true,
      service_documentation: `${origin}/`,
    });
  }
  return null;
}

export async function handleOAuth(request: Request, env: Env, pathname: string, origin: string): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (pathname === '/register') return request.method === 'POST' ? register(request, env) : error(405, 'invalid_request', 'Use POST');
  if (pathname === '/token') return request.method === 'POST' ? token(request, env) : error(405, 'invalid_request', 'Use POST');
  if (pathname === '/authorize') {
    if (request.method === 'GET') return authorizePage(request, env);
    if (request.method === 'POST') return authorizeSubmit(request, env, origin);
    return error(405, 'invalid_request', 'Use GET or POST');
  }
  return new Response('Not Found', { status: 404 });
}

/** Dynamic client registration. Anyone may register; only the admin key can approve an authorization. */
async function register(request: Request, env: Env): Promise<Response> {
  let body: Record<string, unknown>;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    return error(400, 'invalid_client_metadata', 'Expected a JSON body');
  }
  const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris : [];
  if (!uris.length || !uris.every(isAllowedRedirect)) {
    return error(400, 'invalid_redirect_uri', 'redirect_uris must be https, or http on localhost');
  }
  const name = typeof body.client_name === 'string' && body.client_name.trim()
    ? body.client_name.trim().slice(0, 100)
    : 'MCP client';
  const clientId = random('mcpc_');
  await env.DB
    .prepare(`INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, ?, ?)`)
    .bind(clientId, name, JSON.stringify(uris), Date.now())
    .run();
  return json(
    {
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: name,
      redirect_uris: uris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    },
    201
  );
}

async function checkAuthorize(db: D1Database, params: URLSearchParams | FormData): Promise<AuthorizeRequest | { problem: string }> {
  const get = (name: string) => {
    const value = params.get(name);
    return typeof value === 'string' ? value : '';
  };
  if (get('response_type') !== 'code') return { problem: 'Only the authorization code flow is supported.' };
  if (get('code_challenge_method') !== 'S256') return { problem: 'PKCE with S256 is required.' };
  const challenge = get('code_challenge');
  if (challenge.length < 43 || challenge.length > 128) return { problem: 'The code challenge is malformed.' };
  const clientId = get('client_id');
  const redirectUri = get('redirect_uri');
  if (!clientId || !redirectUri) return { problem: 'client_id and redirect_uri are required.' };
  const client = await db
    .prepare(`SELECT client_id, client_name, redirect_uris FROM oauth_clients WHERE client_id = ?`)
    .bind(clientId)
    .first<ClientRow>();
  if (!client) return { problem: 'Unknown client. Add the MCP server again so it can register.' };
  let registered: string[] = [];
  try {
    registered = JSON.parse(client.redirect_uris) as string[];
  } catch {
    // treated as no registered redirects
  }
  if (!registered.includes(redirectUri)) return { problem: 'redirect_uri does not match the registered value.' };
  return {
    client,
    clientId,
    redirectUri,
    state: get('state') || null,
    challenge,
    resource: get('resource') || null,
  };
}

async function authorizePage(request: Request, env: Env): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const checked = await checkAuthorize(env.DB, params);
  if ('problem' in checked) return errorPage(checked.problem, 400);
  const groups = await groupChoices(env.DB);
  return html(approvalPage(checked, slug(checked.client.client_name), groups, groups[0]?.id ?? ''));
}

async function authorizeSubmit(request: Request, env: Env, origin: string): Promise<Response> {
  const form = new URLSearchParams(await request.text());
  const checked = await checkAuthorize(env.DB, form);
  if ('problem' in checked) return errorPage(checked.problem, 400);

  const agentId = (form.get('agent_id') ?? '').trim().slice(0, 200);
  const groups = await groupChoices(env.DB);
  const groupId = groups.find(g => g.id === form.get('group_id'))?.id ?? '';
  if (!agentId) return html(approvalPage(checked, '', groups, groupId, 'Give the agent a name.'), 400);
  if (!(await adminKeyMatches(env, form.get('admin_key') ?? ''))) {
    return html(approvalPage(checked, agentId, groups, groupId, 'That admin key is not right.'), 401);
  }

  const code = random('mcode_');
  await env.DB
    .prepare(
      `INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, agent_id, group_id, resource, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(await sha256(code), checked.clientId, checked.redirectUri, checked.challenge, agentId, groupId, checked.resource, Date.now() + CODE_TTL)
    .run();
  // iss lets RFC 9207 clients confirm the code came from the server they discovered
  return new Response(null, {
    status: 302,
    headers: {
      Location: addParams(checked.redirectUri, { code, state: checked.state ?? undefined, iss: origin }),
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

async function token(request: Request, env: Env): Promise<Response> {
  const form = new URLSearchParams(await request.text());
  const grant = form.get('grant_type');
  if (grant === 'authorization_code') return codeGrant(env, form);
  if (grant === 'refresh_token') return refreshGrant(env, form);
  return error(400, 'unsupported_grant_type', 'Use authorization_code or refresh_token');
}

async function codeGrant(env: Env, form: URLSearchParams): Promise<Response> {
  const code = form.get('code') ?? '';
  const verifier = form.get('code_verifier') ?? '';
  const redirectUri = form.get('redirect_uri') ?? '';
  const clientId = form.get('client_id') ?? '';
  if (!code || !verifier || !redirectUri || !clientId) {
    return error(400, 'invalid_request', 'code, code_verifier, redirect_uri and client_id are required');
  }
  if (verifier.length < 43 || verifier.length > 128) return error(400, 'invalid_grant', 'Malformed code_verifier');

  const row = await env.DB
    .prepare(`SELECT code_hash, client_id, redirect_uri, code_challenge, agent_id, group_id, used_at, expires_at FROM oauth_codes WHERE code_hash = ?`)
    .bind(await sha256(code))
    .first<{
      code_hash: string; client_id: string; redirect_uri: string; code_challenge: string;
      agent_id: string; group_id: string; used_at: number | null; expires_at: number;
    }>();
  if (!row) return error(400, 'invalid_grant', 'Unknown authorization code');
  if (row.client_id !== clientId) return error(400, 'invalid_grant', 'The code was issued to another client');
  if (row.redirect_uri !== redirectUri) return error(400, 'invalid_grant', 'redirect_uri does not match');
  if (row.used_at || row.expires_at <= Date.now()) return error(400, 'invalid_grant', 'Authorization code expired or was already used');
  if ((await s256(verifier)) !== row.code_challenge) return error(400, 'invalid_grant', 'code_verifier does not match');

  // Single use, even if two requests race
  const used = await env.DB
    .prepare(`UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL`)
    .bind(Date.now(), row.code_hash)
    .run();
  if (!used.meta.changes) return error(400, 'invalid_grant', 'Authorization code was already used');
  await env.DB.prepare(`UPDATE oauth_clients SET last_used_at = ? WHERE client_id = ?`).bind(Date.now(), clientId).run();

  const credential = await createOAuthKey(env.DB, row.agent_id, row.group_id, clientId);
  return json(await accessTokenResponse(env, credential.id, credential.refresh_token, clientId));
}

async function refreshGrant(env: Env, form: URLSearchParams): Promise<Response> {
  const refreshToken = form.get('refresh_token') ?? '';
  const clientId = form.get('client_id') ?? '';
  if (!refreshToken || !clientId) return error(400, 'invalid_request', 'refresh_token and client_id are required');

  const row = await env.DB
    .prepare(`SELECT id, client_id FROM agent_keys WHERE key_hash = ? AND kind = 'oauth' AND revoked_at IS NULL`)
    .bind(await sha256(refreshToken))
    .first<{ id: string; client_id: string | null }>();
  if (!row) return error(400, 'invalid_grant', 'Refresh token is unknown or revoked');
  if (row.client_id !== clientId) return error(400, 'invalid_grant', 'The refresh token belongs to another client');

  // The refresh token does not rotate, so a lost reply cannot strand the client
  return json(await accessTokenResponse(env, row.id, refreshToken, clientId));
}

async function accessTokenResponse(env: Env, keyId: string, refreshToken: string, clientId: string) {
  const accessToken = random('mat_');
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(`DELETE FROM oauth_tokens WHERE key_id = ? AND expires_at <= ?`).bind(keyId, now),
    env.DB
      .prepare(`INSERT INTO oauth_tokens (token_hash, key_id, client_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)`)
      .bind(await sha256(accessToken), keyId, clientId, now + ACCESS_TOKEN_TTL, now),
  ]);
  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL / 1000,
    refresh_token: refreshToken,
  };
}

/** Removes codes and access tokens that can no longer be used. */
export async function pruneOAuth(db: D1Database, now = Date.now()): Promise<number> {
  const codes = await db.prepare(`DELETE FROM oauth_codes WHERE expires_at < ?`).bind(now - CODE_TTL).run();
  const tokens = await db.prepare(`DELETE FROM oauth_tokens WHERE expires_at < ?`).bind(now - 24 * 60 * 60 * 1000).run();
  return (codes.meta.changes ?? 0) + (tokens.meta.changes ?? 0);
}

function html(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "frame-ancestors 'none'; base-uri 'none'",
    },
  });
}

function errorPage(message: string, status: number): Response {
  return html(
    `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cannot authorize</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#0f1117;color:#e2e4f0;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}
.card{background:#1a1d27;border:1px solid #2e3149;border-radius:8px;padding:2rem;max-width:440px}h1{font-size:1.2rem;margin:0 0 .75rem}p{color:#8b8fa8;line-height:1.5}</style></head>
<body><main class="card"><h1>Cannot authorize</h1><p>${escapeHtml(message)}</p></main></body></html>`,
    status
  );
}

type GroupChoice = { id: string; name: string };

async function groupChoices(db: D1Database): Promise<GroupChoice[]> {
  return (await db.prepare(`SELECT id, name FROM share_groups ORDER BY created_at`).all<GroupChoice>()).results;
}

function approvalPage(auth: AuthorizeRequest, agentId: string, groups: GroupChoice[], groupId: string, problem = ''): string {
  let redirectOrigin = auth.redirectUri;
  try {
    redirectOrigin = new URL(auth.redirectUri).origin;
  } catch {
    // shown as-is; it was validated against the registration
  }
  const hidden = [
    ['response_type', 'code'],
    ['client_id', auth.clientId],
    ['redirect_uri', auth.redirectUri],
    ['state', auth.state ?? ''],
    ['code_challenge', auth.challenge],
    ['code_challenge_method', 'S256'],
    ['resource', auth.resource ?? ''],
  ]
    .map(([name, value]) => `<input type="hidden" name="${name}" value="${escapeHtml(value!)}">`)
    .join('\n      ');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Authorize ${escapeHtml(auth.client.client_name)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #0f1117; color: #e2e4f0; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; }
  .card { background: #1a1d27; border: 1px solid #2e3149; border-radius: 8px; padding: 2rem; width: 100%; max-width: 440px; }
  h1 { font-size: 1.2rem; margin: 0 0 .35rem; }
  .sub { color: #8b8fa8; font-size: .875rem; line-height: 1.5; margin: 0 0 1.25rem; }
  label { display: block; font-size: .8rem; color: #8b8fa8; margin-bottom: .35rem; }
  input[type=text], input[type=password], select { width: 100%; padding: .6rem .75rem; background: #0f1117; border: 1px solid #2e3149; border-radius: 8px; color: #e2e4f0; font-size: .9rem; box-sizing: border-box; margin-bottom: 1rem; }
  button { width: 100%; padding: .6rem 1rem; background: #6c8eff; color: #fff; border: none; border-radius: 8px; font-size: .9rem; font-weight: 600; cursor: pointer; }
  button:hover { background: #8aa3ff; }
  .problem { border-left: 3px solid #ff6b6b; background: #22253a; padding: .6rem .8rem; font-size: .82rem; margin-bottom: 1rem; }
  .help { color: #8b8fa8; font-size: .75rem; line-height: 1.5; margin: .75rem 0 0; }
</style>
</head>
<body>
  <main class="card">
    <h1>Connect ${escapeHtml(auth.client.client_name)}</h1>
    <p class="sub">This app wants to read and write memories as the agent below. Its key will appear in the dashboard under Agent keys, where you can revoke it.</p>
    ${problem ? `<div class="problem">${escapeHtml(problem)}</div>` : ''}
    <form method="post" action="/authorize">
      ${hidden}
      <label for="agent_id">Agent name</label>
      <input type="text" id="agent_id" name="agent_id" value="${escapeHtml(agentId)}" placeholder="claude-code" maxlength="200" required>
      ${groups.length ? `<label for="group_id">Share memories with (an agent already in a group stays there)</label>
      <select id="group_id" name="group_id">
        ${[...groups, { id: '', name: 'Nobody' }].map(g =>
          `<option value="${escapeHtml(g.id)}"${g.id === groupId ? ' selected' : ''}>${escapeHtml(g.name)}</option>`).join('')}
      </select>` : ''}
      <label for="admin_key">Admin key</label>
      <input type="password" id="admin_key" name="admin_key" placeholder="Bearer token" autocomplete="off" required>
      <button type="submit">Approve</button>
    </form>
    <p class="help">Approving sends a one-time code to ${escapeHtml(redirectOrigin)}. The access token it receives lasts an hour and refreshes on its own.</p>
  </main>
  <script>try { const saved = sessionStorage.getItem('mcp-key'); if (saved) document.getElementById('admin_key').value = saved; } catch (e) {}</script>
</body>
</html>`;
}
