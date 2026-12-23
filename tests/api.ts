// Tiny client for scripts: bun tests/api.ts GET state   (a body may be JSON or @file)
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
const base = `http://127.0.0.1:${process.env.UAO_PORT ?? 4600}`, token = readFileSync(join(process.env.UAO_HOME ?? join(homedir(), '.uao'), 'token'), 'utf8').trim();
export async function api(method: string, path: string, body?: unknown): Promise<any> {
  const r = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j: any = await r.json(); if (!r.ok) throw new Error(j.error); return j;
}
/** Compact status of one run, for polling from a shell. */
export async function brief(id: string) {
  const s = await api('GET', '/api/state'), r = s.runs.find((x: any) => x.id === id);
  return [`run ${r.id} ${r.status} planner=${r.planner ?? '-'} ${r.error ?? ''}`, ...r.tasks.map((t: any) => `  ${t.key} [${t.status}] deps=${t.deps} ${t.attempts.map((a: any) => `${a.role}:${a.model.split('/').pop()}→${a.outcome ?? '…'}`).join(' | ')} gates=${t.gates.map((g: any) => g.name + (g.ok ? '+' : '-')).join(',')} reviews=${t.reviews.map((v: any) => v.by + ':' + v.verdict).join(',')} ${t.error ?? ''}`)].join('\n');
}
if (import.meta.main) { const [m, p, b] = process.argv.slice(2); console.log(m === 'brief' ? await brief(p!) : JSON.stringify(await api(m!, '/api/' + p, b ? JSON.parse(b.startsWith('@') ? readFileSync(b.slice(1), 'utf8') : b) : undefined), null, 1)); }
