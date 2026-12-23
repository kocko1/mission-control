import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { HOME, PROVIDERS, type Candidate, type Provider } from './config.ts';
import { cleanEnv, exec, killTree } from './proc.ts';
import { lines } from './sandbox.ts';
import { id, kv } from './db.ts';
import { thinkApi } from './api-brain.ts';
import { openSession, type Tool } from './mcp.ts';

/**
 * A "brain" is an official vendor CLI running on the host under the user's own login, with every built-in tool
 * disabled. It can think and call the MCP tools of exactly one sandbox. The orchestrator never reads a credential.
 */
const WIN = process.platform === 'win32';
function binary(p: Provider): string | null {
  const name = { claude: 'claude', opencode: 'opencode', gemini: 'agy' }[p];
  const found = Bun.which(name);
  if (!found || !WIN || found.toLowerCase().endsWith('.exe')) return found;
  // npm shims are .cmd files, which cannot take arbitrary arguments safely; use the executable behind them.
  const real = join(dirname(found), 'node_modules', ...(p === 'claude' ? ['@anthropic-ai', 'claude-code', 'bin', 'claude.exe'] : ['@opencode', 'cli', 'bin', 'opencode.exe']));
  return existsSync(real) ? real : null;
}

export type ErrorKind = 'rate_limit' | 'auth' | 'crash' | 'stalled' | 'timeout' | 'model';
export interface Outcome { ok: boolean; aborted?: boolean; errorKind?: ErrorKind; error?: string; text: string; ms: number; input: number; output: number; cached: number; cost: number }
export interface BrainOpts {
  candidate: Candidate; system: string; prompt: string; tools: Tool[];
  stallMs: number; wallMs: number; signal: AbortSignal; onText: (t: string) => void;
  /** Lets the engine stop a brain once its result is in, or inject a fault. */
  control?: (c: { finish: () => void; fail: (k: ErrorKind, msg: string) => void }) => void;
}

export function classify(text: string): ErrorKind {
  if (/\b429\b|\b529\b|rate.?limit|quota|usage limit|limit reached|too many requests|overloaded|resource.?exhausted|insufficient (credit|balance)/i.test(text)) return 'rate_limit';
  if (/\b40[13]\b|unauthori[sz]ed|not logged in|please (run )?\/?log.?in|authenticat|invalid api key|api.?key not valid/i.test(text)) return 'auth';
  if (/model.{0,40}(not found|not available|unknown|unsupported|does not exist)|unknown model|invalid model/i.test(text)) return 'model';
  return 'crash';
}

/** Shutdown stops the models but leaves sandboxes running, so the next start resumes from the files on disk. */
const alive = new Set<number>();
export const stopBrains = () => { for (const pid of alive) killTree(pid); };

/**
 * Antigravity cannot switch its built-in tools off, and its permission rules miss some (web search, subagents, scheduling).
 * A pre-tool hook refuses every built-in by name. Its session starts with the full tool list, so a name this list does not
 * know (a newer version added a tool) stops the session before the model acts; the name is remembered and it starts again.
 */
const AGY_ALLOWED = new Set(['call_mcp_tool', 'finish', 'wait', 'wait_5_seconds']);
const AGY_BUILTIN = ('ask_custom_permission ask_permission ask_question browser_click_element browser_drag_pixel_to_pixel browser_get_dom browser_get_network_request browser_input browser_list_network_requests browser_mouse_down browser_mouse_up browser_move_mouse browser_press_key browser_refresh_page browser_resize_window browser_scroll browser_scroll_dom browser_select_option browser_subagent capture_browser_console_logs capture_browser_screenshot click_browser_pixel command_status define_subagent delete_knowledge execute_browser_javascript find_by_name generate_image grep_search invoke_subagent list_browser_pages list_dir list_permissions list_plugin_accounts list_resources manage_inbox manage_subagents manage_task multi_replace_file_content notebook_edit notebook_execution open_browser_url read_browser_page read_resource read_url_content replace_file_content run_command run_workflow schedule search_marketplace search_web sed_file send_command_input send_message view_file write_to_file').split(' ');
const agyDenied = () => [...AGY_BUILTIN, ...kv.get<string[]>('agy-tools', [])];
const DENY = '{"decision":"deny","reason":"Only the sandbox tools are allowed here"}';

const ARG_LIMIT = 20_000;   // Windows caps a command line at 32k characters

export async function think(o: BrainOpts): Promise<Outcome> {
  if (!(PROVIDERS as readonly string[]).includes(o.candidate.provider)) return thinkApi(o);
  const { candidate: c } = o, t0 = Date.now(), dir = join(HOME, 'brains', id(10));
  const r: Outcome = { ok: false, text: '', ms: 0, input: 0, output: 0, cached: 0, cost: 0 };
  const exe = binary(c.provider as Provider);
  if (!exe) return { ...r, errorKind: 'crash', error: `${c.provider} CLI is not installed` };
  mkdirSync(join(dir, 'cwd'), { recursive: true });

  const tools = [...o.tools];
  let prompt = o.prompt, stdin: string | undefined, session = '';
  if (c.provider !== 'claude') {
    prompt = `${o.system}\n\n${prompt}`;
    if (prompt.length > ARG_LIMIT) {
      const full = prompt;
      tools.push({ name: 'read_brief', description: 'Returns your complete instructions.', inputSchema: { type: 'object', properties: {} }, call: async () => full });
      prompt = 'Call the read_brief tool now. It returns your complete instructions; carry them out fully using the other sandbox tools.';
    }
  }
  const mcp = openSession(tools);
  const put = (rel: string, v: unknown) => { const f = join(dir, rel); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, typeof v === 'string' ? v : JSON.stringify(v)); return f; };
  let args: string[], env: Record<string, string> = {};
  if (c.provider === 'claude') {
    stdin = prompt;
    env = { MCP_TOOL_TIMEOUT: '660000', MCP_TIMEOUT: '30000' };
    args = ['-p', '--model', c.model, ...(c.effort ? ['--effort', c.effort] : []), '--restricted', '--tools', '', '--strict-mcp-config', '--mcp-config', put('mcp.json', { mcpServers: { sandbox: { type: 'http', url: mcp.url } } }),
      '--allowedTools', 'mcp__sandbox', '--setting-sources', '', '--disable-slash-commands', '--no-session-persistence', '--output-format', 'stream-json', '--verbose', '--system-prompt', o.system];
  } else if (c.provider === 'opencode') {
    put('config/opencode/opencode.json', { $schema: 'https://opencode.ai/config.json', share: 'disabled', autoupdate: false, permission: { '*': 'deny', 'sandbox*': 'allow' }, mcp: { sandbox: { type: 'remote', url: mcp.url, enabled: true, timeout: 660_000 } } });
    put('config/opencode/AGENTS.md', 'You work only through the sandbox_* tools.');
    env = { XDG_CONFIG_HOME: join(dir, 'config'), OPENCODE_DISABLE_CLAUDE_CODE: '1' };
    args = ['run', '--standalone', '--archived', '--format', 'json', '-m', c.model + (c.effort ? `#${c.effort}` : ''), prompt];
  } else {
    // A private profile folder keeps the user's global MCP servers, rules and hooks out. The login itself lives in the OS keychain.
    put('home/.gemini/config/mcp_config.json', { mcpServers: { sandbox: { url: mcp.url } } });
    put('home/.gemini/config/hooks.json', { only_sandbox: { PreToolUse: [{ matcher: agyDenied().join('|'), hooks: [{ type: 'command', command: WIN ? `echo ${DENY}` : `echo '${DENY}'`, timeout: 10 }] }] } });
    env = WIN ? { USERPROFILE: join(dir, 'home') } : { HOME: join(dir, 'home') };
    const model = /-(low|medium|high|xhigh)$/.test(c.model) ? c.model : `${c.model}-${c.effort ?? 'medium'}`;
    args = ['--no-server', '--model', model, '--mode', 'default', '--settings', JSON.stringify({ permissions: { allow: ['mcp(sandbox/*)'], deny: ['command(*)', 'read_file(*)', 'write_file(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)'] } }),
      '--output-format', 'stream-json', '-p', prompt];
  }

  const p = Bun.spawn([exe, ...args], { cwd: join(dir, 'cwd'), env: cleanEnv(env), stdin: stdin === undefined ? 'ignore' : new Blob([stdin]), stdout: 'pipe', stderr: 'pipe', windowsHide: true });
  alive.add(p.pid);
  let stop: { kind: ErrorKind | 'done' | 'abort'; msg: string } | undefined, last = Date.now(), reported = '';
  const end = (kind: NonNullable<typeof stop>['kind'], msg: string) => { if (!stop) { stop = { kind, msg }; killTree(p.pid); } };
  o.control?.({ finish: () => setTimeout(() => end('done', ''), 8000), fail: (k, m) => end(k, m) });
  const onAbort = () => end('abort', 'cancelled');
  if (o.signal.aborted) onAbort(); else o.signal.addEventListener('abort', onAbort, { once: true });
  // A long sandbox command is progress, not a stall, so tool traffic counts as activity.
  let busy = 0;
  for (const t of tools) { const f = t.call; t.call = async a => { busy++; last = Date.now(); try { return await f(a); } finally { busy--; last = Date.now(); } }; }
  const watch = setInterval(() => {
    if (Date.now() - t0 > o.wallMs) end('timeout', `exceeded ${Math.round(o.wallMs / 60000)} min`);
    else if (!busy && Date.now() - last > o.stallMs) end('stalled', `no activity for ${Math.round(o.stallMs / 1000)}s`);
  }, 2000);

  let buf = '';
  const say = (t: string) => { r.text = (r.text + t).slice(-20_000); buf += t; if (buf.length > 160 || buf.includes('\n')) { o.onText(buf); buf = ''; } };
  const noise: string[] = [];
  const onLine = (l: string) => {
    last = Date.now();
    let e: any; try { e = JSON.parse(l); } catch { noise.push(l); return; }
    if (c.provider === 'claude') {
      if (e.type === 'assistant') for (const b of e.message?.content ?? []) if (b.type === 'text') say(b.text + '\n');
      if (e.type === 'result') {
        for (const u of Object.values<any>(e.modelUsage ?? {})) { r.input += u.inputTokens + u.cacheCreationInputTokens; r.output += u.outputTokens; r.cached += u.cacheReadInputTokens; }
        r.cost += e.total_cost_usd ?? 0;
        if (e.is_error) reported = String(e.result ?? e.errors?.join('; ') ?? e.subtype);
      }
    } else if (c.provider === 'opencode') {
      if (!session && e.sessionID) { session = e.sessionID; kv.set('oc-sessions', [...kv.get<string[]>('oc-sessions', []), session]); }
      if (e.type === 'text') say((e.part?.text ?? '') + '\n');
      if (e.type === 'step_finish') { const k = e.part?.tokens ?? {}; r.input += k.input ?? 0; r.output += (k.output ?? 0) + (k.reasoning ?? 0); r.cached += k.cache?.read ?? 0; r.cost += e.part?.cost ?? 0; }
      if (e.type === 'error') reported = JSON.stringify(e.error ?? e).slice(0, 600);
    } else {
      const s = e.step_update, known = agyDenied(), novel = (e.init?.tools ?? []).filter((t: string) => /^\w+$/.test(t) && !AGY_ALLOWED.has(t) && !known.includes(t));
      if (novel.length) { kv.set('agy-tools', [...kv.get<string[]>('agy-tools', []), ...novel]); end('crash', 'relock'); }
      if (s?.step_type === 'tool' && s.state === 'DONE' && !AGY_ALLOWED.has(s.tool_name)) end('crash', `stopped: the built-in tool ${s.tool_name} ran outside the sandbox`);
      if (s?.step_type === 'agent_response' && s.text_delta) say(s.text_delta);
      if (e.result) {
        const u = e.result.usage ?? {}; r.input += u.input_tokens ?? 0; r.output += u.output_tokens ?? 0; r.cached += u.cache_read_tokens ?? 0;
        if (e.result.status !== 'SUCCESS') reported = JSON.stringify(e.result).slice(0, 600);
      }
      if (e.event === 'error') reported = JSON.stringify(e).slice(0, 600);
    }
  };
  let stderr = '';
  await Promise.all([lines(p.stdout, onLine), lines(p.stderr, l => { last = Date.now(); stderr = (stderr + l + '\n').slice(-4000); })]).catch(() => {});
  const code = await p.exited; alive.delete(p.pid);
  clearInterval(watch); o.signal.removeEventListener('abort', onAbort); mcp.close();
  if (buf) o.onText(buf);
  if (session) void forget(session).finally(() => clean(dir)); else clean(dir);

  r.ms = Date.now() - t0;
  if (stop?.msg === 'relock') return think(o);
  if (stop?.kind === 'abort') return { ...r, aborted: true, error: 'cancelled' };
  if (stop?.kind === 'done') return { ...r, ok: true };
  if (stop) return { ...r, errorKind: stop.kind, error: stop.msg };
  if (reported || code !== 0) {
    const msg = (reported || stderr || noise.join('\n') || `exited with code ${code}`).trim().slice(-600);
    return { ...r, errorKind: classify(msg), error: msg };
  }
  return { ...r, ok: true };
}
/** OpenCode stores sessions in the user's own history; remove ours, and after a crash, any that were left. */
async function forget(session: string) {
  const exe = binary('opencode'); if (!exe) return;
  const r = await exec([exe, 'session', 'delete', '--standalone', session], { timeoutMs: 30_000 });
  if (r.code === 0 || /not found/i.test(r.err + r.out)) kv.set('oc-sessions', kv.get<string[]>('oc-sessions', []).filter(s => s !== session));
}
export const forgetLeftovers = async () => { for (const s of kv.get<string[]>('oc-sessions', [])) await forget(s); };
function clean(dir: string, tries = 5) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { if (tries) setTimeout(() => clean(dir, tries - 1), 1500); }
}

export async function catalog() {
  const [oc, ag] = await Promise.all([
    binary('opencode') ? exec([binary('opencode')!, 'models', '--standalone'], { timeoutMs: 60_000 }) : null,
    binary('gemini') ? exec([binary('gemini')!, 'models'], { timeoutMs: 60_000 }) : null,
  ]);
  const gem = [...new Set((ag?.out ?? '').split('\n').map(l => l.split(/\s/)[0]!).filter(m => /^gemini-.*-(low|medium|high|xhigh)$/.test(m)).map(m => m.replace(/-(low|medium|high|xhigh)$/, '')))];
  return {
    claude: { ready: !!binary('claude') && existsSync(join(homedir(), '.claude', '.credentials.json')), models: ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5'].map(m => 'claude:' + m) },
    opencode: { ready: oc?.code === 0, models: (oc?.out ?? '').split('\n').map(s => s.trim()).filter(s => /^[\w-]+\/[\w.-]+$/.test(s)).map(m => 'opencode:' + m) },
    gemini: { ready: gem.length > 0, models: gem.map(m => 'gemini:' + m) },
  };
}
