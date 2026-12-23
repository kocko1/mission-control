import type { Sandbox } from './sandbox.ts';

type Schema = Record<string, unknown>;
export interface Tool { name: string; description: string; inputSchema: Schema; call: (a: Record<string, any>) => Promise<string> }
const str = { type: 'string' }, num = { type: 'integer' }, strs = { type: 'array', items: str };
const obj = (properties: Record<string, unknown>, required: string[]): Schema => ({ type: 'object', properties, required, additionalProperties: false });

export type OnTool = (e: { tool: string; arg: string; code: number; out: string; ms: number; write: boolean }) => void;

/** The only tools any model ever gets. Each is bound at construction to a single container. */
export function sandboxTools(sb: Sandbox, on: OnTool, readonly = false): Tool[] {
  const op = (name: string, description: string, props: Record<string, unknown>, required: string[], arg: (a: any) => string, write = false): Tool => ({
    name, description, inputSchema: obj(props, required),
    call: async a => {
      const t = Date.now(), r = await sb.call(name, a);
      on({ tool: name, arg: arg(a).slice(0, 400), code: r.code, out: r.out.slice(-1500), ms: Date.now() - t, write });
      return name === 'bash' || r.code ? `exit ${r.code}\n${r.out}` : r.out || '(empty)';
    },
  });
  const tools = [
    op('bash', 'Run a bash command in /work, the repository root, inside an isolated Linux sandbox. State persists on disk between calls, not in the shell. Package installs work through read-only mirrors; other network access is blocked.',
      { command: str, timeout_s: { ...num, description: 'default 120, max 600' } }, ['command'], a => String(a.command)),
    op('read_file', 'Read a text file with line numbers.', { path: str, offset: num, limit: num }, ['path'], a => String(a.path)),
    op('search', 'Regex search over file contents (ripgrep).', { pattern: str, path: str, glob: str }, ['pattern'], a => `${a.pattern} ${a.path ?? ''}`),
    op('list_files', 'List repository files, optionally filtered by glob.', { path: str, glob: str }, [], a => `${a.path ?? '.'} ${a.glob ?? ''}`),
  ];
  if (!readonly) tools.push(
    op('write_file', 'Create or overwrite a file.', { path: str, content: str }, ['path', 'content'], a => String(a.path), true),
    op('edit_file', 'Replace exact text in a file. old_text must match exactly once unless replace_all is true.', { path: str, old_text: str, new_text: str, replace_all: { type: 'boolean' } }, ['path', 'old_text', 'new_text'], a => String(a.path), true));
  return tools;
}

/** Structured output as a tool: validation errors go straight back to the model, identically for every provider. */
export const submit = (name: string, description: string, props: Record<string, unknown>, required: string[], accept: (a: any) => string | void): Tool =>
  ({ name, description, inputSchema: obj(props, required), call: async a => { const problem = accept(a); return problem ? `REJECTED: ${problem}\nFix this and call ${name} again.` : 'Accepted. You are done; stop now.'; } });
export const schema = { str, num, strs, obj };

// ── streamable-HTTP host, loopback only; an unguessable path per brain is its capability ───────
const sessions = new Map<string, Tool[]>();
const server = Bun.serve({
  hostname: '127.0.0.1', port: 0, idleTimeout: 0,
  async fetch(req, srv) {
    srv.timeout(req, 0);
    const tools = sessions.get(new URL(req.url).pathname.split('/')[2] ?? '');
    if (!tools || req.headers.get('origin')) return new Response('not found', { status: 404 });
    if (req.method !== 'POST') return new Response(null, { status: 405 });
    let m: any; try { m = await req.json(); } catch { return new Response('bad json', { status: 400 }); }
    if (m.id === undefined) return new Response(null, { status: 202 });
    const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id: m.id, result });
    const fail = (code: number, message: string) => Response.json({ jsonrpc: '2.0', id: m.id, error: { code, message } });
    switch (m.method) {
      case 'initialize': return ok({ protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'sandbox', version: '1.0.0' } });
      case 'ping': return ok({});
      case 'tools/list': return ok({ tools: tools.map(({ call: _, ...t }) => t) });
      case 'tools/call': {
        const t = tools.find(x => x.name === m.params?.name);
        if (!t) return fail(-32602, 'unknown tool');
        try {
          const text = await t.call(m.params.arguments ?? {});
          return ok({ content: [{ type: 'text', text }], isError: text.startsWith('REJECTED') });
        } catch (e) { return ok({ content: [{ type: 'text', text: String((e as Error).message) }], isError: true }); }
      }
      default: return fail(-32601, 'method not found');
    }
  },
});
export function openSession(tools: Tool[]) {
  const token = crypto.randomUUID().replaceAll('-', '') + crypto.randomUUID().replaceAll('-', '');
  sessions.set(token, tools);
  return { url: `http://127.0.0.1:${server.port}/mcp/${token}`, close: () => void sessions.delete(token) };
}
export const stopMcp = () => server.stop(true);
