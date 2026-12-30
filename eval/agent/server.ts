// The real server code over HTTP on this machine, with a throwaway database, so agents under test can connect to it.
// Each set of instructions gets its own path: /<name>/mcp. Only the wording is swapped; the tools behave the same.
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { registerHooks } from 'node:module';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { Instructions } from './instructions.ts';

// Wrangler imports .bin files as an ArrayBuffer and .wasm files as a module; do the same here
registerHooks({
  load(url, context, next) {
    if (!/\.(bin|wasm)$/.test(url)) return next(url, context);
    const file = JSON.stringify(fileURLToPath(url));
    return {
      format: 'module', shortCircuit: true,
      source: `import { readFileSync } from 'node:fs'; const b = readFileSync(${file}); export default ${url.endsWith('.wasm') ? 'new WebAssembly.Module(b)' : 'b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)'};`,
    };
  },
});

export async function serve(db: D1Database, ai: Ai, variants: Record<string, Instructions>) {
  const worker = (await import('../../src/index.ts')).default;
  const env = { DB: db, AI: ai, API_KEY: '' };
  const http = createServer(async (req, res) => {
    try {
      const [, name = '', path = ''] = req.url!.match(/^\/([^/]+)(\/.*)$/) ?? [];
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(c as Buffer);
      const body = Buffer.concat(chunks).toString();
      const reply = await worker.fetch(
        new Request(`http://local${path}`, { method: req.method, headers: req.headers as Record<string, string>, body: body || undefined }) as any,
        env, { waitUntil: (p: Promise<unknown>) => void p.catch(() => {}), passThroughOnException() {} } as any
      );
      let text = await reply.text();
      const method = body && JSON.parse(body).method;
      if (method === 'initialize' || method === 'tools/list') text = JSON.stringify(reword(JSON.parse(text), variants[name]!));
      res.writeHead(reply.status, { 'Content-Type': reply.headers.get('Content-Type') ?? 'application/json' }).end(text);
    } catch (e) {
      console.error('server', e);
      res.writeHead(500).end();
    }
  });
  await new Promise<void>(done => http.listen(0, '127.0.0.1', done));
  return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, close: () => http.close() };
}

function reword(reply: any, v: Instructions) {
  if (reply.result?.serverInfo && v.instructions !== undefined) {
    if (v.instructions) reply.result.instructions = v.instructions;
    else delete reply.result.instructions;
  }
  for (const t of reply.result?.tools ?? []) {
    t.description = v.tools?.[t.name] ?? t.description;
    for (const [arg, text] of Object.entries(v.args?.[t.name] ?? {})) t.inputSchema.properties[arg].description = text;
  }
  return reply;
}
