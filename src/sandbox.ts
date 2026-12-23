import { rmSync } from 'node:fs';
import { INSTANCE, type Config, type Gate } from './config.ts';
import { exec, must, killTree, Mutex, cleanEnv, sleep } from './proc.ts';
import type { GateResult } from './db.ts';

const LABEL = `uao=${INSTANCE}`, GATEWAY = `uao-gateway-${INSTANCE}`;
const docker = (...a: string[]) => must(['docker', ...a]);
const tryDocker = (...a: string[]) => exec(['docker', ...a]);

const MIRROR_ENV: Record<string, string> = {
  npm_config_registry: 'http://gateway:4873', YARN_NPM_REGISTRY_SERVER: 'http://gateway:4873', YARN_UNSAFE_HTTP_WHITELIST: 'gateway',
  PIP_INDEX_URL: 'http://gateway:3141/simple/', PIP_TRUSTED_HOST: 'gateway', UV_DEFAULT_INDEX: 'http://gateway:3141/simple/',
  GOPROXY: 'http://gateway:3143', GOSUMDB: 'off',
  HTTPS_PROXY: 'http://gateway:8888', https_proxy: 'http://gateway:8888', NO_PROXY: 'gateway,localhost,127.0.0.1', no_proxy: 'gateway,localhost,127.0.0.1',
};

// ── gateway ──────────────────────────────────────────────────────────────────────────────────
const policy: Record<string, string[]> = {};
const owners = new Map<string, (e: { ok: boolean; target: string; why?: string }) => void>();
const gw = new Mutex();
let tail: Bun.Subprocess | undefined;

async function pushPolicy() {
  await must(['docker', 'exec', '-i', GATEWAY, 'sh', '-c', 'cat > /tmp/policy.tmp && mv /tmp/policy.tmp /tmp/policy.json'], { input: JSON.stringify(policy) });
}
const ensureGateway = () => gw.run(async () => {
  if ((await tryDocker('inspect', '-f', '{{.State.Running}}', GATEWAY)).out.trim() !== 'true') {
    await tryDocker('rm', '-f', GATEWAY);
    await docker('run', '-d', '--name', GATEWAY, '--label', LABEL, '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only', '--tmpfs', '/tmp', '--memory', '256m', '--pids-limit', '128', 'uao-gateway');
    tail?.kill(); tail = undefined;
  }
  if (!tail) {
    const p = tail = Bun.spawn(['docker', 'logs', '-f', '--tail', '0', GATEWAY], { env: cleanEnv(), stdout: 'pipe', stderr: 'ignore', windowsHide: true });
    void lines(p.stdout, l => { try { const e = JSON.parse(l); owners.get(e.src)?.(e); } catch { /* not a log record */ } }).finally(() => { if (tail === p) tail = undefined; });
  }
});

export async function lines(stream: ReadableStream<Uint8Array>, f: (l: string) => void) {
  const dec = new TextDecoder(); let buf = '';
  for await (const c of stream as any) { buf += dec.decode(c, { stream: true }); let i; while ((i = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l.trim()) f(l); } }
  if (buf.trim()) f(buf);
}

export async function dockerReady(start = true): Promise<boolean> {
  if ((await tryDocker('info', '--format', '{{.ServerVersion}}')).code === 0) return true;
  if (!start) return false;
  await exec(['docker', 'desktop', 'start'], { timeoutMs: 180_000 });
  for (let i = 0; i < 30; i++) { if ((await tryDocker('info', '--format', '{{.ServerVersion}}')).code === 0) return true; await sleep(2000); }
  return false;
}
/** Everything this instance owns in Docker, for reconciliation and for proving a clean teardown. */
export async function inventory() {
  const [c, n] = await Promise.all([tryDocker('ps', '-a', '--filter', `label=${LABEL}`, '--format', '{{.Names}}'), tryDocker('network', 'ls', '--filter', `label=${LABEL}`, '--format', '{{.Name}}')]);
  const l = (s: string) => s.split('\n').map(x => x.trim()).filter(Boolean);
  return { containers: l(c.out).filter(x => x !== GATEWAY), networks: l(n.out) };
}
/** Removes a sandbox and its network, and confirms both are gone. Docker can time out killing a container full of runaway processes. */
export async function destroy(name: string) {
  let why = '';
  for (let i = 0; i < 6; i++) {
    if (i) await sleep(1000 * i);
    const rm = await tryDocker('rm', '-f', '-v', name);
    await tryDocker('network', 'disconnect', '-f', name, GATEWAY);
    const net = await tryDocker('network', 'rm', name);
    const gone = (r: { code: number; err: string }) => r.code === 0 || /no such|not found/i.test(r.err);
    if (gone(rm) && gone(net)) return;
    why = (gone(rm) ? net.err : rm.err).trim().slice(-300);
  }
  throw new Error(`could not fully remove sandbox ${name}: ${why}`);
}
export async function stopGateway() { tail?.kill(); await tryDocker('rm', '-f', GATEWAY); }

// ── sandbox ──────────────────────────────────────────────────────────────────────────────────
export class Sandbox {
  private hand?: Bun.Subprocess<'pipe', 'pipe', 'ignore'>;
  private waiting = new Map<number, (r: { code: number; out: string }) => void>();
  private seq = 0;
  private ip = '';
  private reviving?: Promise<void>;
  private constructor(readonly name: string, private readonly cfg: Config, private readonly onEgress: (e: { ok: boolean; target: string; why?: string }) => void) {}

  static async create(name: string, cfg: Config, onEgress: (e: { ok: boolean; target: string; why?: string }) => void): Promise<Sandbox> {
    await ensureGateway();
    await destroy(name);
    // One internal network per sandbox: no route out, and no route to any sibling.
    await docker('network', 'create', '--internal', '--label', LABEL, name);
    try {
      await docker('network', 'connect', '--alias', 'gateway', name, GATEWAY);
      const env = Object.entries(MIRROR_ENV).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
      await docker('run', '-d', '--name', name, '--label', LABEL, '--network', name, '--dns', '127.0.0.1', '--hostname', 'sandbox',
        '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--user', 'agent', '--pids-limit', '512',
        '--memory', `${cfg.memoryMb}m`, '--memory-swap', `${cfg.memoryMb}m`, '--cpus', String(cfg.cpus), ...env, cfg.image, 'bash', '-c', 'while :; do sleep 3600 & wait; done');   // PID 1 reaps orphans and survives `kill -1`
      return await Sandbox.attach(name, cfg, onEgress);
    } catch (e) { await destroy(name); throw e; }
  }
  static async attach(name: string, cfg: Config, onEgress: (e: { ok: boolean; target: string; why?: string }) => void) {
    const s = new Sandbox(name, cfg, onEgress);
    await ensureGateway();
    await s.register();
    return s;
  }
  private async register() {
    owners.delete(this.ip); delete policy[this.ip];
    this.ip = (await docker('inspect', '-f', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', this.name)).trim();
    owners.set(this.ip, this.onEgress); policy[this.ip] = this.cfg.egressAllow;
    await gw.run(pushPolicy);
  }
  /** A fork bomb can starve the container until not even its own timeout runs. Restarting kills every process and keeps every file. */
  private revive() {
    return this.reviving ??= (async () => {
      killTree(this.hand?.pid); this.hand = undefined;
      await exec(['docker', 'restart', '-t', '0', this.name], { timeoutMs: 90_000 });
      await this.register();
    })().finally(() => { this.reviving = undefined; });
  }

  private start() {
    const p = Bun.spawn(['docker', 'exec', '-i', this.name, 'node', '/opt/uao/hand.mjs'], { env: cleanEnv(), stdin: 'pipe', stdout: 'pipe', stderr: 'ignore', windowsHide: true });
    this.hand = p;
    void lines(p.stdout, l => { try { const m = JSON.parse(l); const w = this.waiting.get(m.id); if (w) { this.waiting.delete(m.id); w({ code: Number(m.code), out: String(m.out) }); } } catch { /* sandbox output is untrusted; ignore noise */ } });
    void p.exited.then(() => {
      if (this.hand === p) this.hand = undefined;
      for (const [k, w] of this.waiting) { this.waiting.delete(k); w({ code: 137, out: 'the sandbox executor was killed; it restarts on the next call' }); }
    });
    return p;
  }
  /** Runs a tool operation inside the container and nowhere else. */
  async call(op: string, args: Record<string, unknown>): Promise<{ code: number; out: string }> {
    await this.reviving;
    const limit = op === 'bash' ? Math.min(Math.max(Number(args.timeout_s) || 120, 1), 600) : 60;
    const p = this.hand ?? this.start(), n = ++this.seq;
    return new Promise(res => {
      const t = setTimeout(() => {
        this.waiting.delete(n);
        void this.revive().catch(() => {}).then(() => res({ code: 124, out: 'The sandbox stopped responding, so all of its processes were killed. Your files are intact.' }));
      }, (limit + 15) * 1000);
      this.waiting.set(n, r => { clearTimeout(t); res(r); });
      p.stdin.write(JSON.stringify({ id: n, op, args }) + '\n'); p.stdin.flush();
    });
  }

  /** Separate process with a pinned environment: worker-edited shell profiles or a tampered hand cannot influence it. */
  async sh(cmd: string, opt: { timeoutS?: number; input?: string } = {}) {
    const t = opt.timeoutS ?? 120;
    const r = await exec(['docker', 'exec', ...(opt.input === undefined ? [] : ['-i']), '-w', '/work', this.name, 'timeout', '-k', '5', String(t), 'bash', '--noprofile', '--norc', '-c', cmd], { input: opt.input, timeoutMs: (t + 20) * 1000 });
    return { code: r.code, out: r.out, err: r.err };
  }
  private async mustSh(cmd: string, opt?: { timeoutS?: number; input?: string }) {
    const r = await this.sh(cmd, opt); if (r.code) throw new Error(`sandbox: ${(r.err || r.out).trim().slice(-600)}`); return r.out;
  }

  async seed(bareDir: string) {
    try {
      const tar = Bun.spawn(['tar', '-C', bareDir, '-cf', '-', '.'], { env: cleanEnv(), stdout: 'pipe', stderr: 'ignore', windowsHide: true });
      const un = Bun.spawn(['docker', 'exec', '-i', this.name, 'sh', '-c', 'rm -rf /tmp/src && mkdir /tmp/src && tar -C /tmp/src -xf -'], { env: cleanEnv(), stdin: tar.stdout, stdout: 'ignore', stderr: 'pipe', windowsHide: true });
      const err = await new Response(un.stderr).text();
      if (await un.exited) throw new Error('seeding sandbox failed: ' + err.slice(-400));
      await this.mustSh(`find /work -mindepth 1 -delete; git clone -q /tmp/src /work && rm -rf /tmp/src && cd /work && git remote remove origin && git checkout -q -B work && git tag -f uao-base >/dev/null \
        && git config user.name agent && git config user.email agent@sandbox && printf 'node_modules/\\n__pycache__/\\n.venv/\\n.pytest_cache/\\n.ruff_cache/\\n*.pyc\\n' >> .git/info/exclude`);
    } finally { rmSync(bareDir, { recursive: true, force: true }); }
  }
  checkpoint = (msg: string) => this.sh(`rm -f .git/index.lock; git add -A && git -c core.hooksPath=/dev/null commit -q --no-verify -m "$(cat)"; git rev-parse HEAD`, { input: msg });
  resetTo = (sha: string) => this.sh(`git reset -q --hard ${/^[0-9a-f]{40}$/.test(sha) ? sha : 'HEAD'} && git clean -fdq`);
  async patch() {
    const diff = 'git diff --binary --full-index --no-ext-diff --no-textconv --no-color uao-base HEAD';
    const p = await this.mustSh(diff);
    // Non-UTF-8 text would be damaged in transit; re-encode everything as Git's ASCII binary format in that case.
    return p.includes('\uFFFD') ? this.mustSh(`echo '* -diff' > .git/info/attributes; ${diff}; r=$?; rm .git/info/attributes; exit $r`) : p;
  }
  wipStat = async () => (await this.sh('git add -AN . 2>/dev/null; git diff --stat --no-color uao-base | tail -40')).out.trim();

  async gates(gates: Gate[], onResult: (g: GateResult) => void = () => {}): Promise<GateResult[]> {
    const out: GateResult[] = [];
    for (const g of gates) {
      const t = Date.now(), r = await this.sh(`exec 2>&1; ${g.cmd}`, { timeoutS: g.timeoutS ?? 600 });
      const text = r.out.length > 16_000 ? r.out.slice(0, 4000) + '\n…\n' + r.out.slice(-12_000) : r.out;
      const res: GateResult = { name: g.name, cmd: g.cmd, ok: r.code === 0, ms: Date.now() - t, out: text + (r.code === 124 ? '\n[gate timed out]' : r.code ? `\n[exit ${r.code}]` : '') };
      out.push(res); onResult(res);
      if (!res.ok) break;                                   // later gates depend on earlier ones; one trace at a time is clearer
    }
    return out;
  }
  /** Kills anything a worker left running (dev servers, miners) without touching files: kill -1 spares only PID 1. */
  quiet = async () => { killTree(this.hand?.pid); this.hand = undefined; 
    const t = Date.now(); await this.sh('kill -9 -1', { timeoutS: 5 });
    if (Date.now() - t > 20_000) await this.revive();
  };
  async nuke() {
    killTree(this.hand?.pid); this.hand = undefined;
    owners.delete(this.ip); delete policy[this.ip];
    await destroy(this.name);
  }
}
