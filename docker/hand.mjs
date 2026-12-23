// The "hand": a persistent NDJSON executor inside the sandbox. One request per line on stdin,
// one response per line on stdout. Avoids paying a `docker exec` round trip per tool call.
import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const ROOT = '/work';
const MAX = 30_000;
const at = p => path.resolve(ROOT, String(p ?? '.'));
const clip = s => s.length <= MAX ? s : s.slice(0, MAX * 0.3) + `\n… [${s.length - MAX} chars clipped] …\n` + s.slice(-MAX * 0.7);

function run(cmd, args, { timeout = 120, input } = {}) {
  return new Promise(res => {
    const p = spawn(cmd, args, { cwd: ROOT, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', timedOut = false, done = false;
    const add = d => { out += d; if (out.length > 4_000_000) out = out.slice(0, 1_000_000) + out.slice(-1_000_000); };
    p.stdout.on('data', add); p.stderr.on('data', add);
    const kill = () => { try { process.kill(-p.pid, 'SIGKILL'); } catch {} };
    const t = setTimeout(() => { timedOut = true; kill(); }, timeout * 1000);
    const finish = code => {
      if (done) return; done = true; clearTimeout(t);
      res({ code: timedOut ? 124 : code ?? 137, out: clip(out) + (timedOut ? `\n[timed out after ${timeout}s and was killed]` : '') });
    };
    p.on('error', e => { out += e.message; finish(127); });
    // 'exit', not 'close': a backgrounded server may hold the pipes open forever.
    p.on('exit', c => setTimeout(() => finish(c), 60));
    p.stdin.on('error', () => {}); p.stdin.end(input ?? '');
  });
}

const ops = {
  bash: a => run('bash', ['-c', String(a.command)], { timeout: Math.min(Math.max(+a.timeout_s || 120, 1), 600) }),
  async read_file(a) {
    const lines = (await fs.readFile(at(a.path), 'utf8')).split('\n');
    const from = Math.max((+a.offset || 1) - 1, 0), n = +a.limit || 1200;
    const body = lines.slice(from, from + n).map((l, i) => `${from + i + 1}\t${l}`).join('\n');
    return { code: 0, out: clip(body) + (from + n < lines.length ? `\n[${lines.length} lines total]` : '') };
  },
  async write_file(a) {
    await fs.mkdir(path.dirname(at(a.path)), { recursive: true });
    await fs.writeFile(at(a.path), String(a.content));
    return { code: 0, out: `wrote ${a.path} (${String(a.content).length} chars)` };
  },
  async edit_file(a) {
    const src = await fs.readFile(at(a.path), 'utf8');
    const n = a.old_text ? src.split(a.old_text).length - 1 : 0;
    if (!n) return { code: 1, out: 'old_text not found; read the file again and match it exactly' };
    if (n > 1 && !a.replace_all) return { code: 1, out: `old_text occurs ${n} times; add context or set replace_all` };
    await fs.writeFile(at(a.path), src.split(a.old_text).join(a.new_text));
    return { code: 0, out: `edited ${a.path} (${n} replacement${n > 1 ? 's' : ''})` };
  },
  search: a => run('rg', ['-n', '--hidden', '-g', '!.git', '-g', '!node_modules', '--max-columns', '300', '-m', '200',
    ...(a.glob ? ['-g', String(a.glob)] : []), '-e', String(a.pattern), '--', at(a.path)]),
  list_files: a => run('rg', ['--files', '--hidden', '-g', '!.git', '-g', '!node_modules', ...(a.glob ? ['-g', String(a.glob)] : []), '--', at(a.path)]),
};

process.stdout.write('{"ready":true}\n');
readline.createInterface({ input: process.stdin }).on('line', async line => {
  let id;
  try {
    const m = JSON.parse(line); id = m.id;
    if (!Object.hasOwn(ops, m.op)) throw new Error('unknown op ' + m.op);
    process.stdout.write(JSON.stringify({ id, ...await ops[m.op](m.args ?? {}) }) + '\n');
  } catch (e) { process.stdout.write(JSON.stringify({ id, code: 1, out: String(e.message) }) + '\n'); }
}).on('close', () => process.exit(0));
