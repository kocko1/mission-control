import type { BrainOpts, ErrorKind, Outcome } from './brains.ts';
import { classify } from './brains.ts';
import * as conns from './connections.ts';
import type { Tool } from './mcp.ts';
import { sleep } from './proc.ts';

/**
 * Agent loop for providers reached with an API key. There is no CLI and no host tool here at all: the model can only
 * name a tool from `o.tools`, each of which is bound to one sandbox.
 */
interface Call { id: string; name: string; args: any; bad?: string }
interface Turn { calls: Call[]; stop?: string; fail?: { kind: ErrorKind; msg: string } }
interface Usage { input: number; output: number; cached: number }
interface Format {
  url(): string; body(): unknown;
  /** Starts a turn; returns a sink for stream events and a function that ends the turn and yields its result. */
  turn(say: (t: string) => void, usage: (u: Usage) => void): { event(e: any): void; end(): Turn };
  results(r: { call: Call; text: string; error: boolean }[]): void;
}
const parse = (s: string): { args: any; bad?: string } => { if (!s.trim()) return { args: {} }; try { const args = JSON.parse(s); return args && typeof args === 'object' ? { args } : { args: {}, bad: 'arguments must be a JSON object' }; } catch { return { args: {}, bad: 'arguments were not valid JSON' }; } };

/** Messages API. History stays append-only and every block, thinking included, goes back exactly as received. */
function anthropic(o: BrainOpts, c: conns.Connection): Format {
  const messages: any[] = [{ role: 'user', content: o.prompt }], { model, effort } = o.candidate;
  return {
    url: () => `${c.baseUrl}/v1/messages`,
    body: () => ({
      model, max_tokens: 32_000, stream: true, system: o.system, messages,
      ...(o.tools.length ? { tools: o.tools.map(t => ({ name: t.name, description: t.description, input_schema: t.inputSchema })) } : {}),
      ...(effort ? { output_config: { effort } } : {}), ...(c.type === 'claude' ? { cache_control: { type: 'ephemeral' } } : {}),
    }),
    turn(say, usage) {
      const blocks: any[] = [], json: string[] = []; let stop = '', fail: Turn['fail'];
      return {
        event(e) {
          const count = (u: any) => u && usage({ input: (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0), output: u.output_tokens ?? 0, cached: u.cache_read_input_tokens ?? 0 });
          if (e.type === 'message_start') { const { output_tokens: _, ...u } = e.message?.usage ?? {}; count(u); }
          else if (e.type === 'content_block_start') { blocks[e.index] = { ...e.content_block }; json[e.index] = ''; }
          else if (e.type === 'content_block_delta') {
            const b = blocks[e.index], d = e.delta;
            if (d.type === 'text_delta') { b.text = (b.text ?? '') + d.text; say(d.text); }
            else if (d.type === 'input_json_delta') json[e.index] += d.partial_json;
            else if (d.type === 'thinking_delta') b.thinking = (b.thinking ?? '') + d.thinking;
            else if (d.type === 'signature_delta') b.signature = d.signature;
          } else if (e.type === 'content_block_stop') { const b = blocks[e.index]; if (b?.type === 'tool_use' && json[e.index]) { const p = parse(json[e.index]!); b.input = p.args; if (p.bad) json[e.index] = '\0' + p.bad; } }
          else if (e.type === 'message_delta') { stop = e.delta?.stop_reason ?? stop; count({ output_tokens: e.usage?.output_tokens }); }
          else if (e.type === 'error') fail = { kind: classify(`${e.error?.type} ${e.error?.message}`), msg: e.error?.message ?? 'stream error' };
        },
        end() {
          if (fail) return { calls: [], fail };
          if (!stop) return { calls: [], fail: { kind: 'crash', msg: 'the reply was cut off' } };
          if (stop === 'refusal') return { calls: [], fail: { kind: 'model', msg: 'the model declined this request' } };
          if (stop === 'max_tokens' || stop === 'model_context_window_exceeded') return { calls: [], fail: { kind: 'crash', msg: `stopped at a length limit (${stop})` } };
          const content = blocks.filter(Boolean); if (content.length) messages.push({ role: 'assistant', content });
          return { stop, calls: blocks.flatMap((b, i) => b?.type === 'tool_use' ? [{ id: b.id, name: b.name, args: b.input ?? {}, bad: json[i]?.startsWith('\0') ? json[i]!.slice(1) : undefined }] : []) };
        },
      };
    },
    results: r => void messages.push({ role: 'user', content: r.map(x => ({ type: 'tool_result', tool_use_id: x.call.id, content: x.text, ...(x.error ? { is_error: true } : {}) })) }),
  };
}

/** Chat Completions, as spoken by OpenAI, OpenRouter, Ollama, LM Studio, vLLM and most gateways. */
function openai(o: BrainOpts, c: conns.Connection): Format {
  const messages: any[] = [{ role: 'system', content: o.system }, { role: 'user', content: o.prompt }], { model, effort } = o.candidate;
  return {
    url: () => `${c.baseUrl}/chat/completions`,
    body: () => ({ model, stream: true, stream_options: { include_usage: true }, messages, ...(effort ? { reasoning_effort: effort } : {}),
      ...(o.tools.length ? { tools: o.tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } })) } : {}) }),
    turn(say, usage) {
      const msg: any = { role: 'assistant', content: '' }, calls: any[] = []; let stop = '', fail: Turn['fail'];
      return {
        event(e) {
          if (e.error) { const m = String(e.error.message ?? e.error); fail = { kind: classify(`${e.error.code ?? ''} ${m}`), msg: m }; return; }
          if (e.usage) { const hit = e.usage.prompt_tokens_details?.cached_tokens ?? 0; usage({ input: (e.usage.prompt_tokens ?? 0) - hit, output: e.usage.completion_tokens ?? 0, cached: hit }); }
          const ch = e.choices?.[0]; if (!ch) return;
          stop = ch.finish_reason ?? stop;
          for (const [k, v] of Object.entries<any>(ch.delta ?? ch.message ?? {})) {
            if (k === 'role' || v == null) continue;
            if (k === 'tool_calls') v.forEach((t: any, pos: number) => {
              const at = t.index ?? (t.id ? (calls.findIndex(x => x?.id === t.id) + 1 || calls.length + 1) - 1 : pos);
              const { index: _, function: f, ...rest } = t, x = calls[at] ??= { type: 'function', function: { name: '', arguments: '' } };
              Object.assign(x, Object.fromEntries(Object.entries(rest).filter(([, w]) => w != null && w !== '')));   // keeps vendor extras such as signatures
              x.function.name ||= f?.name ?? ''; x.function.arguments += typeof f?.arguments === 'object' ? JSON.stringify(f.arguments) : f?.arguments ?? '';
            });
            // Some reasoning models need their own extra text fields (for example reasoning_content) sent back.
            else if (typeof v === 'string') { msg[k] = (msg[k] ?? '') + v; if (k === 'content') say(v); }
          }
        },
        end() {
          if (fail) return { calls: [], fail };
          if (stop === 'length') return { calls: [], fail: { kind: 'crash', msg: 'stopped at a length limit' } };
          if (stop === 'content_filter') return { calls: [], fail: { kind: 'model', msg: 'the provider filtered this request' } };
          const used = calls.filter(Boolean); if (!stop && !used.length && !msg.content) return { calls: [], fail: { kind: 'crash', msg: 'the reply was empty or cut off' } };
          used.forEach((x, i) => { x.id ||= `call_${messages.length}_${i}`; }); if (used.length) msg.tool_calls = used;
          messages.push(msg);
          return { stop, calls: used.map(x => ({ id: x.id, name: x.function.name, ...parse(x.function.arguments) })) };
        },
      };
    },
    results: r => { for (const x of r) messages.push({ role: 'tool', tool_call_id: x.call.id, content: x.text }); },
  };
}

/** Native Gemini. Parts go back untouched, because a function call without its thought signature is rejected. */
function gemini(o: BrainOpts, c: conns.Connection): Format {
  const contents: any[] = [{ role: 'user', parts: [{ text: o.prompt }] }], { model, effort } = o.candidate;
  return {
    url: () => `${c.baseUrl}/models/${model}:streamGenerateContent?alt=sse`,
    body: () => ({ contents, systemInstruction: { parts: [{ text: o.system }] }, ...(effort ? { generationConfig: { thinkingConfig: { thinkingLevel: effort.toUpperCase() } } } : {}),
      ...(o.tools.length ? { tools: [{ functionDeclarations: o.tools.map(t => ({ name: t.name, description: t.description, parametersJsonSchema: t.inputSchema })) }] } : {}) }),
    turn(say, usage) {
      const parts: any[] = []; let stop = '', fail: Turn['fail'];
      return {
        event(e) {
          if (e.error) { fail = { kind: classify(`${e.error.code} ${e.error.status} ${e.error.message}`), msg: e.error.message }; return; }
          if (e.promptFeedback?.blockReason) fail = { kind: 'model', msg: `blocked: ${e.promptFeedback.blockReason}` };
          const u = e.usageMetadata; if (u) { const hit = u.cachedContentTokenCount ?? 0; usage({ input: (u.promptTokenCount ?? 0) - hit, output: (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0), cached: hit }); }
          const k = e.candidates?.[0]; if (!k) return;
          stop = k.finishReason ?? stop;
          for (const p of k.content?.parts ?? []) {
            const last = parts.at(-1), plain = (x: any) => x && Object.keys(x).length === 1 && typeof x.text === 'string';
            if (plain(p) && plain(last)) last.text += p.text; else parts.push({ ...p });
            if (p.text && !p.thought) say(p.text);
          }
        },
        end() {
          if (fail) return { calls: [], fail };
          if (stop !== 'STOP') return { calls: [], fail: { kind: /SAFETY|BLOCK|PROHIBITED|SPII|RECITATION/.test(stop) ? 'model' : 'crash', msg: stop ? `stopped early (${stop})` : 'the reply was cut off' } };
          if (parts.length) contents.push({ role: 'model', parts });
          return { stop, calls: parts.filter(p => p.functionCall).map(p => ({ id: p.functionCall.id ?? '', name: p.functionCall.name, args: p.functionCall.args ?? {} })) };
        },
      };
    },
    results: r => void contents.push({ role: 'user', parts: r.map(x => ({ functionResponse: { ...(x.call.id ? { id: x.call.id } : {}), name: x.call.name, response: x.error ? { error: x.text } : { result: x.text } } })) }),
  };
}

const MAX_TURNS = 200;
class Fail extends Error { constructor(readonly kind: ErrorKind, msg: string, readonly again = false, readonly wait = 0) { super(msg); } }

export async function thinkApi(o: BrainOpts): Promise<Outcome> {
  const t0 = Date.now(), r: Outcome = { ok: false, text: '', ms: 0, input: 0, output: 0, cached: 0, cost: 0 };
  const conn = conns.get(o.candidate.provider);
  if (!conn) return { ...r, errorKind: 'model', error: 'this API connection was removed' };
  const key = await conns.keyOf(conn.id).catch(() => null);
  if (conn.hasKey && !key) return { ...r, errorKind: 'auth', error: `the key for ${conn.name} is missing from the credential store; enter it again` };

  const ac = new AbortController();
  let stop: { kind: ErrorKind | 'abort'; msg: string } | undefined, finished = false, last = Date.now(), busy = false;
  const end = (kind: NonNullable<typeof stop>['kind'], msg: string) => { if (!stop) { stop = { kind, msg }; ac.abort(); } };
  const onAbort = () => end('abort', 'cancelled');
  if (o.signal.aborted) onAbort(); else o.signal.addEventListener('abort', onAbort, { once: true });
  o.control?.({ finish: () => { finished = true; }, fail: (k, m) => end(k, m) });
  const watch = setInterval(() => {
    if (Date.now() - t0 > o.wallMs) end('timeout', `exceeded ${Math.round(o.wallMs / 60000)} min`);
    else if (!busy && Date.now() - last > o.stallMs) end('stalled', `no activity for ${Math.round(o.stallMs / 1000)}s`);
  }, 1000);
  const pause = (ms: number) => Promise.race([sleep(ms), new Promise<void>(res => ac.signal.addEventListener('abort', () => res(), { once: true }))]);
  const halted = () => { if (stop) throw new Fail('crash', stop.msg); };

  let buf = '';
  const say = (t: string) => { r.text = (r.text + t).slice(-20_000); buf += t; if (buf.length > 160 || buf.includes('\n')) { o.onText(buf); buf = ''; } };
  const flush = () => { if (buf) o.onText(buf); buf = ''; };
  const fmt = (conn.type === 'gemini' ? gemini : conn.type === 'openai' ? openai : anthropic)(o, conn);

  /** One model turn. Nothing enters the history until the reply is complete, so a broken stream can simply be asked again. */
  const once = async (): Promise<Turn> => {
    const res = await fetch(fmt.url(), { method: 'POST', headers: conns.headers(conn.type, key), body: JSON.stringify(fmt.body()), redirect: 'error', signal: ac.signal });
    last = Date.now();
    if (!res.ok) {
      const text = await res.text(); let m = text; try { const j = JSON.parse(text); m = j?.error?.message ?? j?.[0]?.error?.message ?? j?.message ?? text; } catch { /* plain text */ }
      const kind = res.status === 429 || res.status === 402 || res.status === 529 ? 'rate_limit' : res.status === 401 || res.status === 403 ? 'auth' : res.status === 404 ? 'model' : classify(String(m));
      throw new Fail(kind, `HTTP ${res.status}: ${String(m).slice(0, 500)}`, [408, 429, 500, 502, 503, 504, 529].includes(res.status), Number(res.headers.get('retry-after')) || 0);
    }
    let u: Usage = { input: 0, output: 0, cached: 0 };
    const turn = fmt.turn(say, x => { u = { input: Math.max(u.input, x.input), output: Math.max(u.output, x.output), cached: Math.max(u.cached, x.cached) }; });
    try {
      if (/application\/json/.test(res.headers.get('content-type') ?? '')) { const j: any = await res.json(); for (const e of Array.isArray(j) ? j : [j]) turn.event(e); }
      else {
        const dec = new TextDecoder(); let b = '';
        const line = (l: string) => { if (!l.startsWith('data:')) return; const d = l.slice(5).trim(); if (d && d !== '[DONE]') turn.event(JSON.parse(d)); };
        for await (const chunk of res.body as any) { last = Date.now(); b += dec.decode(chunk, { stream: true }); let i; while ((i = b.indexOf('\n')) >= 0) { line(b.slice(0, i).trimEnd()); b = b.slice(i + 1); } }
        line(b.trimEnd());
      }
    } finally { r.input += u.input; r.output += u.output; r.cached += u.cached; }
    const t = turn.end(); if (t.fail) throw new Fail(t.fail.kind, t.fail.msg, /cut off|empty/.test(t.fail.msg));
    return t;
  };
  const step = async (): Promise<Turn> => {
    for (let n = 1; ; n++) try { return await once(); } catch (x) {
      halted();
      const e = x instanceof Fail ? x : new Fail('crash', `connection failed: ${(x as Error).message}`, true);
      // Short per-minute limits are waited out; anything longer goes to another provider.
      if (n >= 4 || !e.again || e.wait > 30) throw e;
      await pause(e.wait ? e.wait * 1000 : 1000 * 2 ** n); last = Date.now(); halted();
    }
  };

  try {
    halted();
    for (let n = 0; n < MAX_TURNS; n++) {
      const t = await step(); flush();
      if (!t.calls.length) return { ...r, ok: true, ms: Date.now() - t0 };
      const out: Parameters<Format['results']>[0] = [];
      for (const call of t.calls) {
        const tool = o.tools.find((x: Tool) => x.name === call.name); let text: string, error = true;
        busy = true;
        try {
          if (call.bad) text = `Not run: ${call.bad}`; else if (!tool) text = `There is no tool named ${call.name}. Available: ${o.tools.map(x => x.name).join(', ')}`;
          else { text = await tool.call(call.args); error = text.startsWith('REJECTED'); }
        } catch (e) { text = (e as Error).message; } finally { busy = false; last = Date.now(); }
        halted(); out.push({ call, text, error });
      }
      if (finished) return { ...r, ok: true, ms: Date.now() - t0 };
      fmt.results(out);
    }
    throw new Fail('timeout', `no result after ${MAX_TURNS} turns`);
  } catch (e) {
    r.ms = Date.now() - t0;
    if (stop?.kind === 'abort') return { ...r, aborted: true, error: 'cancelled' };
    const kind = stop ? stop.kind as ErrorKind : e instanceof Fail ? e.kind : 'crash';
    return { ...r, errorKind: kind, error: conns.redact(stop?.msg ?? (e as Error).message, key) };
  } finally { flush(); clearInterval(watch); o.signal.removeEventListener('abort', onAbort); }
}
