import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.UAO_INSTANCE = 'test';
process.env.UAO_HOME ??= mkdtempSync(join(tmpdir(), 'uao-t-'));
const conns = await import('../src/connections.ts');
const { kv } = await import('../src/db.ts');
const { parseCandidate } = await import('../src/config.ts');
const { think } = await import('../src/brains.ts');

const KEY = 'test-key-' + crypto.randomUUID();
type Reply = (req: Request, body: any, n: number) => Response | Promise<Response>;
let reply: Reply = () => new Response('', { status: 500 }), models: Reply, n = 0, bodies: any[] = [], seen: Request[] = [];
const srv = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(q) { seen.push(q); if (q.method === 'GET') return models(q, null, 0); const b = await q.json(); bodies.push(b); return reply(q, b, ++n); } });
const base = `http://127.0.0.1:${srv.port}`;
const sse = (...e: unknown[]) => new Response(e.map(x => `data: ${JSON.stringify(x)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
beforeEach(() => { n = 0; bodies = []; seen = []; models = () => Response.json({ data: [{ id: 'm1' }, { id: 'vendor/m2:free' }] }); });
afterAll(async () => { for (const c of conns.list()) await conns.remove(c.id); srv.stop(true); });

/** Fixed providers point at the real services, so format tests redirect them to the local server after saving. */
async function connect(type: string, name: string) {
  const c = await conns.save({ type: type === 'openai' ? 'openai' : 'anthropic', name, baseUrl: base, key: KEY });
  kv.set('connections', conns.list().map(x => x.id === c.id ? { ...x, type, baseUrl: base } : x));
  return c.id;
}
const echo = (log: any[]) => [{ name: 'echo', description: 'Echo', inputSchema: { type: 'object', properties: { v: { type: 'string' } } }, call: async (a: any) => { log.push(a.v); return 'got ' + a.v; } }];
const run = (id: string, tools: any[] = [], extra = {}) => think({ candidate: parseCandidate(`${id}:m1`), system: 'S', prompt: 'P', tools, stallMs: 20_000, wallMs: 25_000, signal: new AbortController().signal, onText: () => {}, ...extra });

describe('formats', () => {
  test('Messages API: parallel calls, thinking echoed exactly, append-only history', async () => {
    const id = await connect('claude', 'Fmt Claude'), log: any[] = [];
    const thinking = { type: 'thinking', thinking: '', signature: 'SIG+/=' };
    reply = (q, b, k) => {
      expect(q.headers.get('x-api-key')).toBe(KEY); expect(new URL(q.url).pathname).toBe('/v1/messages');
      for (const bad of ['temperature', 'top_p', 'thinking', 'tool_choice']) expect(b[bad]).toBeUndefined();
      if (k === 1) return sse({ type: 'message_start', message: { usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 1 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'SIG+/=' } }, { type: 'content_block_stop', index: 0 },
        { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Working' } }, { type: 'content_block_stop', index: 1 },
        ...[2, 3].flatMap(i => [{ type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: 't' + i, name: 'echo', input: {} } }, { type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: '{"v":' } }, { type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: `"${i}"}` } }, { type: 'content_block_stop', index: i }]),
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } });
      expect(b.messages.slice(0, bodies[0].messages.length)).toEqual(bodies[0].messages);
      expect(b.messages[1].content[0]).toEqual(thinking);
      expect(b.messages[2].content).toEqual([{ type: 'tool_result', tool_use_id: 't2', content: 'got 2' }, { type: 'tool_result', tool_use_id: 't3', content: 'got 3' }]);
      return sse({ type: 'message_start', message: { usage: { input_tokens: 30 } } }, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: ' done' } }, { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } });
    };
    const r = await run(id, echo(log));
    expect(r).toMatchObject({ ok: true, text: 'Working done', input: 40, output: 23, cached: 5 }); expect(log).toEqual(['2', '3']);
  });

  test('Gemini: signatures return on the same part, results keep their call id', async () => {
    const id = await connect('gemini', 'Fmt Gemini'), log: any[] = [], call = { functionCall: { name: 'echo', id: 'f1', args: { v: 'g' } }, thoughtSignature: 'TS==' };
    reply = (q, b, k) => {
      expect(q.headers.get('x-goog-api-key')).toBe(KEY); expect(q.url).not.toContain(KEY); expect(q.url).toContain('/models/m1:streamGenerateContent?alt=sse');
      if (k === 1) return sse({ candidates: [{ content: { parts: [{ text: 'Hi' }] } }] }, { candidates: [{ content: { parts: [call] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 2, thoughtsTokenCount: 4 } });
      expect(b.contents[1]).toEqual({ role: 'model', parts: [{ text: 'Hi' }, call] });
      expect(b.contents[2]).toEqual({ role: 'user', parts: [{ functionResponse: { id: 'f1', name: 'echo', response: { result: 'got g' } } }] });
      return sse({ candidates: [{ content: { parts: [{ text: ' bye' }] }, finishReason: 'STOP' }] });
    };
    expect(await run(id, echo(log))).toMatchObject({ ok: true, text: 'Hi bye', input: 9, output: 6 }); expect(log).toEqual(['g']);
  });

  test('Chat Completions: split arguments, vendor extras and reasoning text echoed', async () => {
    const id = await connect('openai', 'Fmt OpenAI'), log: any[] = [], d = (delta: any, finish_reason: any = null) => ({ choices: [{ delta, finish_reason }] });
    reply = (q, b, k) => {
      expect(q.headers.get('authorization')).toBe('Bearer ' + KEY); expect(new URL(q.url).pathname).toBe('/chat/completions');
      if (k === 1) return sse(d({ role: 'assistant', reasoning_content: 'hm' }), d({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'echo', arguments: '{"v"' }, extra_content: { sig: 1 } }] }), d({ tool_calls: [{ index: 0, function: { arguments: ':"o"}' } }, { index: 1, id: 'c2', function: { name: 'echo', arguments: '{oops' } }] }), d({}, 'tool_calls'), { choices: [], usage: { prompt_tokens: 8, completion_tokens: 2 } });
      expect(b.messages[2]).toMatchObject({ role: 'assistant', reasoning_content: 'hm', tool_calls: [{ id: 'c1', extra_content: { sig: 1 }, function: { name: 'echo', arguments: '{"v":"o"}' } }, { id: 'c2' }] });
      expect(b.messages[3]).toEqual({ role: 'tool', tool_call_id: 'c1', content: 'got o' }); expect(b.messages[4].content).toContain('not valid JSON');
      return sse(d({ content: 'ok' }, 'stop'));
    };
    expect(await run(id, echo(log))).toMatchObject({ ok: true, text: 'ok', input: 8 }); expect(log).toEqual(['o']);
  });
});

describe('failures', () => {
  const ok = () => sse({ choices: [{ delta: { content: 'fine' }, finish_reason: 'stop' }] });
  let id = ''; beforeEach(async () => { id = conns.list().find(c => c.name === 'Failures')?.id ?? await connect('openai', 'Failures'); });
  test('waits out a short rate limit', async () => { reply = (_, __, k) => k === 1 ? new Response('{}', { status: 429, headers: { 'retry-after': '1' } }) : ok(); expect(await run(id)).toMatchObject({ ok: true, text: 'fine' }); expect(n).toBe(2); });
  test('hands over at once on a long rate limit', async () => { reply = () => new Response('{"error":{"message":"daily quota"}}', { status: 429, headers: { 'retry-after': '3600' } }); expect(await run(id)).toMatchObject({ ok: false, errorKind: 'rate_limit' }); expect(n).toBe(1); });
  test('asks again after a cut stream without repeating history', async () => { reply = (_, b, k) => { expect(b.messages).toHaveLength(2); return k === 1 ? sse({ choices: [] }) : ok(); }; expect((await run(id)).ok).toBe(true); });
  test('a rejected key never appears in the error', async () => { reply = () => Response.json({ error: { message: `bad key ${KEY}` } }, { status: 401 }); const r = await run(id); expect(r.errorKind).toBe('auth'); expect(JSON.stringify(r)).not.toContain(KEY); });
  test('never follows a redirect with the key', async () => { let hit = false; const other = Bun.serve({ port: 0, fetch: () => { hit = true; return ok(); } }); const ac = new AbortController(); setTimeout(() => ac.abort(), 1500); reply = () => Response.redirect(`http://127.0.0.1:${other.port}/x`, 307); expect((await run(id, [], { signal: ac.signal })).ok).toBe(false); expect(hit).toBe(false); other.stop(true); });
  test('cancelling stops a hanging request', async () => { const ac = new AbortController(); reply = () => new Promise(() => {}); setTimeout(() => ac.abort(), 200); const t = Date.now(); expect(await run(id, [], { signal: ac.signal })).toMatchObject({ ok: false, aborted: true }); expect(Date.now() - t).toBeLessThan(2000); });
  test('stops after the result is submitted instead of paying for another turn', async () => {
    let ctl: any; reply = () => sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c', function: { name: 'submit', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] });
    expect((await run(id, [{ name: 'submit', description: '', inputSchema: {}, call: async () => { ctl.finish(); return 'Accepted'; } }], { control: (c: any) => { ctl = c; } })).ok).toBe(true); expect(n).toBe(1);
  });
});

describe('connections', () => {
  test('finds /v1 by itself and keeps odd model names', async () => { models = q => new URL(q.url).pathname === '/v1/models' ? Response.json({ data: [{ id: 'qwen3.5:9b' }] }) : new Response('404', { status: 404 }); const c = await conns.save({ type: 'openai', name: 'Local', baseUrl: base }); expect(c).toMatchObject({ baseUrl: base + '/v1', models: ['qwen3.5:9b'], hasKey: false }); expect(parseCandidate(`${c.id}:qwen3.5:9b`)).toMatchObject({ provider: 'local', model: 'qwen3.5:9b', family: 'qwen' }); });
  test('cannot take the name of a built-in provider', async () => expect((await conns.save({ type: 'openai', name: 'Claude', baseUrl: base })).id).toBe('claude-2'));
  test('stores no key in the database or its own record', async () => { const c = await conns.save({ type: 'openai', name: 'Secret', baseUrl: base, key: KEY }); expect(JSON.stringify(c) + JSON.stringify(kv.entries(''))).not.toContain(KEY); expect(await conns.keyOf(c.id)).toBe(KEY); });
  test('a saved key is not sent to a new address', async () => { const c = conns.list().find(x => x.name === 'Secret')!; seen = []; await expect(conns.save({ id: c.id, baseUrl: 'http://127.0.0.1:1' })).rejects.toThrow('enter the key again'); expect(seen).toHaveLength(0); });
  test('a rejected key is not saved', async () => { models = () => Response.json({ error: { message: 'no' } }, { status: 401 }); await expect(conns.save({ type: 'openai', name: 'Nope', baseUrl: base, key: KEY })).rejects.toThrow('rejected the key'); expect(conns.list().some(c => c.name === 'Nope')).toBe(false); });
  test.each([['http://example.com/v1', 'https'], ['https://a:b@example.com', 'key field'], ['https://example.com/v1?key=x', 'key field'], ['nonsense', 'full address']])('refuses %s', async (baseUrl, why) => { await expect(conns.save({ type: 'openai', name: 'x', baseUrl })).rejects.toThrow(why); });
  test('removal deletes the key, and is refused while in use', async () => {
    const c = conns.list().find(x => x.name === 'Secret')!; kv.set('config', { roles: { triage: [c.id + ':m1'] } });
    await expect(conns.remove(c.id)).rejects.toThrow('Still used'); kv.set('config', {}); await conns.remove(c.id); expect(await conns.keyOf(c.id)).toBeNull();
  });
});
