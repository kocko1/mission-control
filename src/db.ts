import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { HOME, type Config, type Gate, type Overrides } from './config.ts';

const db = new Database(join(HOME, 'uao.sqlite'), { create: true });
db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, created INT, doc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, run TEXT NOT NULL, ord INT, doc TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS patches(task TEXT PRIMARY KEY, patch TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS usage(id INTEGER PRIMARY KEY, ts INT, run TEXT, task TEXT, role TEXT, provider TEXT, model TEXT, input INT, output INT, cached INT, cost REAL, ms INT, outcome TEXT);
CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, ts INT, run TEXT, task TEXT, kind TEXT, data TEXT);
CREATE INDEX IF NOT EXISTS ev_task ON events(task, id); CREATE INDEX IF NOT EXISTS ev_run ON events(run, id);`);

export type TaskStatus = 'pending' | 'preparing' | 'working' | 'gating' | 'reviewing' | 'ready' | 'merging' | 'merged' | 'nuked' | 'failed' | 'blocked';
export type RunStatus = 'planning' | 'running' | 'review' | 'done' | 'failed' | 'cancelled';
export interface GateResult { name: string; cmd: string; ok: boolean; ms: number; out: string }
export interface Review { by: string; family: string; verdict: 'approve' | 'request_changes'; summary: string; issues: { severity: 'blocker' | 'major' | 'minor'; file?: string; line?: number; detail: string }[] }
export interface Attempt { n: number; role: string; model: string; started: number; ended?: number; outcome?: string; note?: string }
export interface Chaos { kind: 'rate_limit' | 'crash' | 'break'; task?: string; provider?: string; afterWrites?: number; command?: string; times?: number }
export interface Run {
  id: string; created: number; ended?: number; repo: string; branch: string; base: string; goal: string; status: RunStatus;
  summary?: string; error?: string; overrides: Overrides; config: Config; setup: string | null; gates: Gate[]; baseline?: GateResult[]; chaos: Chaos[]; planner?: string;
}
export interface Task {
  id: string; run: string; key: string; ord: number; title: string; spec: string; files: string[]; deps: string[]; acceptance: string[]; complexity: 'low' | 'medium' | 'high';
  status: TaskStatus; base?: string; attempts: Attempt[]; gates: GateResult[]; reviews: Review[]; flags: string[]; message?: string; stat?: { files: number; add: number; del: number };
  error?: string; mergedAs?: string; container?: string; blockedEgress: number; started?: number; ended?: number;
}

type Listener = (e: { type: string; [k: string]: unknown }) => void;
const listeners = new Set<Listener>();
export const subscribe = (l: Listener) => { listeners.add(l); return () => void listeners.delete(l); };
export const emit: Listener = e => { for (const l of listeners) l(e); };

export const id = (n = 6) => Array.from(crypto.getRandomValues(new Uint8Array(n)), b => 'abcdefghjkmnpqrstuvwxyz23456789'[b % 31]).join('');

const q = {
  getKv: db.query<{ v: string }, [string]>('SELECT v FROM kv WHERE k=?'), setKv: db.query('INSERT OR REPLACE INTO kv VALUES(?,?)'),
  putRun: db.query('INSERT OR REPLACE INTO runs VALUES(?,?,?)'), putTask: db.query('INSERT OR REPLACE INTO tasks VALUES(?,?,?,?)'),
  ev: db.query('INSERT INTO events(ts,run,task,kind,data) VALUES(?,?,?,?,?)'),
};
export const kv = {
  get<T>(k: string, fallback: T): T { const r = q.getKv.get(k); return r ? JSON.parse(r.v) : fallback; },
  entries: <T>(prefix: string) => db.query<{ k: string; v: string }, [string]>('SELECT k, v FROM kv WHERE k GLOB ?').all(prefix + '*').map(r => [r.k, JSON.parse(r.v)] as [string, T]),
  set(k: string, v: unknown) { q.setKv.run(k, JSON.stringify(v)); },
};
/** One live object per row. Pipelines hold these across awaits, so a late save can never resurrect stale state. */
const live = new Map<string, any>();
const docs = <T extends { id: string }>(rows: { doc: string }[]) => rows.map(r => { const d = JSON.parse(r.doc) as T; const have = live.get(d.id); if (have) return have as T; live.set(d.id, d); return d; });
export const runs = {
  save(r: Run) { live.set(r.id, r); q.putRun.run(r.id, r.created, JSON.stringify(r)); emit({ type: 'run', run: r }); },
  get: (rid: string) => docs<Run>(db.query<{ doc: string }, [string]>('SELECT doc FROM runs WHERE id=?').all(rid))[0],
  list: (n = 60) => docs<Run>(db.query<{ doc: string }, [number]>('SELECT doc FROM runs ORDER BY created DESC LIMIT ?').all(n)),
};
export const tasks = {
  save(t: Task) { live.set(t.id, t); q.putTask.run(t.id, t.run, t.ord, JSON.stringify(t)); emit({ type: 'task', task: t }); },
  get: (tid: string) => docs<Task>(db.query<{ doc: string }, [string]>('SELECT doc FROM tasks WHERE id=?').all(tid))[0],
  ofRun: (rid: string) => docs<Task>(db.query<{ doc: string }, [string]>('SELECT doc FROM tasks WHERE run=? ORDER BY ord').all(rid)),
};
export const patches = {
  set: (t: string, p: string) => void db.query('INSERT OR REPLACE INTO patches VALUES(?,?)').run(t, p),
  get: (t: string) => db.query<{ patch: string }, [string]>('SELECT patch FROM patches WHERE task=?').get(t)?.patch,
  del: (t: string) => void db.query('DELETE FROM patches WHERE task=?').run(t),
};
export function log(run: string, task: string | null, kind: string, data: Record<string, unknown>) {
  const ts = Date.now(), r = q.ev.run(ts, run, task, kind, JSON.stringify(data));
  emit({ type: 'event', event: { id: Number(r.lastInsertRowid), ts, run, task, kind, data } });
}
export const events = (run: string, task: string | null, limit = 400) =>
  db.query<any, any[]>(`SELECT * FROM events WHERE run=? AND task IS ? ORDER BY id DESC LIMIT ?`).all(run, task, limit).reverse().map(e => ({ ...e, data: JSON.parse(e.data) }));
export const usage = {
  add(u: { run: string; task: string | null; role: string; provider: string; model: string; input: number; output: number; cached: number; cost: number; ms: number; outcome: string }) {
    db.query('INSERT INTO usage(ts,run,task,role,provider,model,input,output,cached,cost,ms,outcome) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(Date.now(), u.run, u.task, u.role, u.provider, u.model, u.input, u.output, u.cached, u.cost, u.ms, u.outcome);
    emit({ type: 'usage', usage: usage.summary() });
  },
  summary: (since = Date.now() - 86_400_000) => db.query<any, [number]>(`SELECT provider, model, COUNT(*) calls, SUM(input) input, SUM(output) output, SUM(cached) cached, SUM(cost) cost, SUM(ms) ms,
    SUM(outcome='provider_error') errors FROM usage WHERE ts>? GROUP BY provider, model ORDER BY provider, calls DESC`).all(since),
};
