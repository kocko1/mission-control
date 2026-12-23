import { spawn as nodeSpawn } from 'node:child_process';

/** Only what a CLI needs to start and find its own login; never the orchestrator's full environment. */
const PASS = /^(systemroot|windir|systemdrive|path|pathext|comspec|temp|tmp|userprofile|homedrive|homepath|home|appdata|localappdata|programdata|programfiles.*|commonprogramfiles.*|username|userdomain|computername|processor_.*|number_of_processors|os|lang|xdg_.*|docker_.*)$/i;
export const cleanEnv = (extra: Record<string, string> = {}): Record<string, string> => {
  const e: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && PASS.test(k)) e[k] = v;
  for (const [k, v] of Object.entries(extra)) { for (const x of Object.keys(e)) if (x.toLowerCase() === k.toLowerCase()) delete e[x]; e[k] = v; }
  return e;
};

export interface Result { code: number; out: string; err: string }
export async function exec(cmd: string[], opt: { cwd?: string; input?: string | Uint8Array; env?: Record<string, string>; timeoutMs?: number } = {}): Promise<Result> {
  const p = Bun.spawn(cmd, { cwd: opt.cwd, env: cleanEnv(opt.env), stdin: opt.input === undefined ? 'ignore' : new Blob([opt.input as string]), stdout: 'pipe', stderr: 'pipe', windowsHide: true });
  const t = setTimeout(() => killTree(p.pid), opt.timeoutMs ?? 120_000);
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const code = await p.exited; clearTimeout(t);
  return { code, out, err };
}
export async function must(cmd: string[], opt?: Parameters<typeof exec>[1]): Promise<string> {
  const r = await exec(cmd, opt);
  if (r.code !== 0) throw new Error(`${cmd.slice(0, 4).join(' ')}… failed (${r.code}): ${(r.err || r.out).trim().slice(-600)}`);
  return r.out;
}
export function killTree(pid: number | undefined) {
  if (!pid) return;
  if (process.platform === 'win32') nodeSpawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
}
export class Mutex {
  private tail: Promise<unknown> = Promise.resolve();
  run<T>(f: () => Promise<T>): Promise<T> { const r = this.tail.then(f, f); this.tail = r.catch(() => {}); return r; }
}
export const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
