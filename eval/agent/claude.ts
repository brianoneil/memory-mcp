// Runs a real agent (Claude Code or Codex, headless) with none of your own settings, memories or MCP servers.
import { execFile, spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';

export interface Turn { user: string; reply: string; calls: { tool: string; input: any; result: string }[] }
export interface Conversation { turns: Turn[]; cost: number; outputTokens: number }

/** Share of the account's 5-hour allowance in use, 0 to 1, as last reported. */
export const usage = { fiveHour: 0, cost: 0 };

const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|T3CODE)/.test(k)));
Object.assign(env, { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
// 'project' only makes it read the AGENTS.md in the scenario's own folder
const clean = ['--setting-sources', 'project', '--strict-mcp-config', '--disable-slash-commands', '--no-session-persistence'];

function run(args: string[], cwd: string, onEvent: (event: any, send: (text: string) => void, end: () => void) => void, first: string) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', ...clean, ...args], { cwd, env });
    const timer = setTimeout(() => child.kill(), 10 * 60_000);
    const send = (text: string) => void child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n');
    let buffer = '', errors = '';
    child.stderr.on('data', d => (errors += d));
    child.stdout.on('data', d => {
      buffer += d;
      for (let nl; (nl = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(nl + 1)) {
        const line = buffer.slice(0, nl);
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.type === 'rate_limit_event') usage.fiveHour = event.rate_limit_info?.unifiedWindows?.five_hour?.utilization ?? usage.fiveHour;
        if (event.type === 'result' && event.is_error) { child.kill(); reject(new Error(`agent failed: ${event.result ?? event.subtype}`)); return; }
        onEvent(event, send, () => child.stdin.end());
      }
    });
    child.on('error', reject);
    child.on('close', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`claude exited with ${code}: ${errors.slice(0, 500)}`)); });
    send(first);
  });
}

interface Talk { messages: string[]; model: string; cwd: string; mcpUrl: string; key: string }

export const converse = (o: Talk): Promise<Conversation> => o.model.startsWith('gpt') ? codex(o) : claude(o);

async function codex(o: Talk): Promise<Conversation> {
  const turns: Turn[] = [];
  let id = '', outputTokens = 0;
  const flags = [
    '--ignore-user-config', '--skip-git-repo-check', '--json', '-m', o.model, '-c', 'approval_policy="never"', '-c', 'sandbox_mode="workspace-write"',
    '-c', 'model_reasoning_effort="medium"', '-c', `mcp_servers.memory.url="${o.mcpUrl}"`, '-c', 'mcp_servers.memory.required=true',
    '-c', `mcp_servers.memory.http_headers={Authorization="Bearer ${o.key}"}`, '-c', 'mcp_servers.memory.default_tools_approval_mode="approve"',
  ];
  try {
    for (const user of o.messages) {
      const running = promisify(execFile)('codex', ['exec', ...(id ? ['resume'] : []), ...flags, ...(id ? [id] : []), user], { cwd: o.cwd, env, maxBuffer: 1e8, timeout: 10 * 60_000 });
      running.child.stdin?.end();
      const { stdout } = await running.catch(e => {
        id ||= String(e.stdout).match(/"thread_id":"([^"]+)"/)?.[1] ?? '';
        throw new Error(`codex failed: ${String(e.stdout).match(/"message":"([^"]+)"[^\n]*\s*$/)?.[1] ?? e.message}`);
      });
      const turn: Turn = { user, reply: '', calls: [] };
      for (const line of stdout.split('\n')) {
        if (!line.startsWith('{')) continue;
        const e = JSON.parse(line);
        if (e.type === 'thread.started') id = e.thread_id;
        if (e.type === 'turn.completed') outputTokens += e.usage.output_tokens;
        if (e.type !== 'item.completed') continue;
        if (e.item.type === 'agent_message') turn.reply += (turn.reply && '\n') + e.item.text;
        if (e.item.type === 'mcp_tool_call') turn.calls.push({ tool: e.item.tool, input: e.item.arguments, result: (e.item.result?.content ?? []).map((c: any) => c.text ?? '').join('') || JSON.stringify(e.item.error ?? '') });
        if (e.item.type === 'file_change') for (const c of e.item.changes) {
          if (c.kind !== 'delete') turn.calls.push({ tool: 'Write', input: { file_path: c.path, content: readFileSync(c.path, 'utf8') }, result: '' });
        }
      }
      turns.push(turn);
    }
  } finally { if (id) await promisify(execFile)('codex', ['delete', id, '--force'], { env }).catch(() => {}); } // keep your session list clean
  return { turns, cost: 0, outputTokens };
}

async function claude(o: Talk): Promise<Conversation> {
  const turns: Turn[] = [{ user: o.messages[0]!, reply: '', calls: [] }];
  const byId = new Map<string, Turn['calls'][0]>();
  let cost = 0, outputTokens = 0, connected = true;
  const mcp = { mcpServers: { memory: { type: 'http', url: o.mcpUrl, headers: { Authorization: `Bearer ${o.key}` } } } };
  await run([
    '--model', o.model, '--mcp-config', JSON.stringify(mcp), '--tools', 'Read,Edit,Write,Glob,Grep,ToolSearch',
    '--allowedTools', 'mcp__memory', '--permission-mode', 'acceptEdits',
  ], o.cwd, (event, send, end) => {
    const turn = turns.at(-1)!;
    if (event.type === 'system' && event.subtype === 'init') connected = event.mcp_servers.every((s: any) => s.status !== 'failed');
    for (const part of Array.isArray(event.message?.content) ? event.message.content : []) {
      if (event.type === 'assistant' && part.type === 'text') turn.reply += (turn.reply && '\n') + part.text;
      if (part.type === 'tool_use') { const c = { tool: part.name.replace('mcp__memory__', ''), input: part.input, result: '' }; byId.set(part.id, c); turn.calls.push(c); }
      if (part.type === 'tool_result' && byId.has(part.tool_use_id)) {
        byId.get(part.tool_use_id)!.result = typeof part.content === 'string' ? part.content : (part.content ?? []).map((p: any) => p.text ?? '').join('');
      }
    }
    if (event.type === 'result') {
      cost = event.total_cost_usd; // running total
      outputTokens += event.usage.output_tokens;
      const next = o.messages[turns.length];
      if (next === undefined) end();
      else { turns.push({ user: next, reply: '', calls: [] }); send(next); }
    }
  }, o.messages[0]!);
  if (!connected) throw new Error('the agent could not connect to the memory server');
  usage.cost += cost;
  return { turns, cost, outputTokens };
}

/** One question to a model with no tools, answered as JSON. */
export async function ask<T>(model: string, system: string, question: string, schema: object, cwd: string): Promise<T> {
  let out: T | undefined;
  await run(['--model', model, '--tools', '', '--system-prompt', system, '--json-schema', JSON.stringify(schema)], cwd, (event, _send, end) => {
    if (event.type === 'result') { out = event.structured_output; usage.cost += event.total_cost_usd; end(); }
  }, question);
  if (!out) throw new Error('no structured answer');
  return out;
}
