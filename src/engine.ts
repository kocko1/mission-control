import { freemem } from 'node:os';
import { readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { HOME, INSTANCE, merge, parseCandidate, validateOverrides, type Candidate, type Config, type Overrides } from './config.ts';
import { id, kv, log, patches, runs, tasks, usage, type Chaos, type GateResult, type Review, type Run, type Task } from './db.ts';
import { forgetLeftovers, think, type BrainOpts, type Outcome } from './brains.ts';
import { Conflict, inspect, Mirror, repoLock } from './git.ts';
import { destroy, dockerReady, inventory, Sandbox } from './sandbox.ts';
import { detect, patchStat, riskFlags } from './detect.ts';
import { checkProviders } from './connections.ts';
import { sandboxTools, schema, submit, type OnTool, type Tool } from './mcp.ts';
import * as P from './prompts.ts';

class Cancelled extends Error { constructor() { super('cancelled'); } }
interface Live { ac: AbortController; sb?: Sandbox; journal: string[]; done: Promise<void> }
const live = new Map<string, Live>();                          // task id → running pipeline
const parked = new Map<string, Sandbox>();                     // task id → sandbox kept for review
const planning = new Map<string, AbortController>();
const cooldown = new Map<string, { until: number; why: string }>();   // provider or provider:model

const cname = (x: string) => `uao-${INSTANCE}-${x}`;
export const globalConfig = () => kv.get<Overrides>('config', {});
export const projectConfig = (repo: string) => kv.get<Overrides>('project:' + repo.toLowerCase(), {});
export const setGlobal = (o: unknown) => kv.set('config', checkProviders(validateOverrides(o)));
export const setProject = (repo: string, o: unknown) => kv.set('project:' + repo.toLowerCase(), checkProviders(validateOverrides(o)));
export const effective = (repo?: string, run?: Overrides) => merge(globalConfig(), repo ? projectConfig(repo) : null, run);
export const cooldowns = () => [...cooldown].filter(([, v]) => v.until > Date.now()).map(([key, v]) => ({ key, ...v }));
export const activity = () => ({ working: live.size, planning: planning.size, parked: parked.size });

const setTask = (t: Task, p: Partial<Task>) => { Object.assign(t, p); tasks.save(t); };
const setRun = (r: Run, p: Partial<Run>) => { Object.assign(r, p); runs.save(r); };
const check = (s: AbortSignal) => { if (s.aborted) throw new Cancelled(); };

// ── choosing and calling models ──────────────────────────────────────────────────────────────
const cooling = (c: Candidate) => [c.provider, c.id].some(k => (cooldown.get(k)?.until ?? 0) > Date.now());
function penalize(c: Candidate, o: Outcome, cfg: Config) {
  // Quota and login problems take the whole provider out; a bad model name only that model.
  const key = o.errorKind === 'rate_limit' || o.errorKind === 'auth' ? c.provider : c.id;
  const ms = o.errorKind === 'rate_limit' || o.errorKind === 'auth' ? cfg.cooldownSeconds * 1000 : o.errorKind === 'model' ? 3_600_000 : 60_000;
  cooldown.set(key, { until: Date.now() + ms, why: `${o.errorKind}: ${(o.error ?? '').slice(0, 160)}` });
}
/** First candidate that is not cooling down or already failed here; a different provider than the last failure is preferred. */
function pick(chain: Candidate[], failed: Set<string>, avoid?: string): Candidate | undefined {
  const ok = chain.filter(c => !failed.has(c.id));
  return ok.find(c => !cooling(c) && c.provider !== avoid) ?? ok.find(c => !cooling(c)) ?? ok[0];
}
const chainOf = (cfg: Config, role: keyof Config['roles']) => cfg.roles[role].map(parseCandidate);

async function ask(run: Run, task: Task | null, role: string, c: Candidate, o: Omit<BrainOpts, 'candidate' | 'stallMs' | 'wallMs' | 'onText'>): Promise<Outcome> {
  log(run.id, task?.id ?? null, 'provider', { role, model: c.id, state: 'start' });
  const r = await think({ ...o, candidate: c, stallMs: run.config.stallSeconds * 1000, wallMs: run.config.attemptMinutes * 60_000, onText: text => log(run.id, task?.id ?? null, 'text', { role, model: c.id, text }) });
  usage.add({ run: run.id, task: task?.id ?? null, role, provider: c.provider, model: c.model, input: r.input, output: r.output, cached: r.cached, cost: r.cost, ms: r.ms, outcome: r.ok ? 'ok' : r.aborted ? 'aborted' : 'provider_error' });
  log(run.id, task?.id ?? null, 'provider', { role, model: c.id, state: r.ok ? 'end' : r.aborted ? 'aborted' : 'error', ms: r.ms, error: r.error, errorKind: r.errorKind });
  if (!r.ok && !r.aborted) penalize(c, r, run.config);
  return r;
}
/** Runs a role down its fallback chain until `result()` yields a value. */
async function askChain<T>(run: Run, task: Task | null, role: string, chain: Candidate[], mk: (c: Candidate) => Omit<BrainOpts, 'candidate' | 'stallMs' | 'wallMs' | 'onText'>, result: (o: Outcome) => T | undefined): Promise<{ value: T; by: Candidate }> {
  const failed = new Set<string>(); let last = 'no model configured';
  for (let c = pick(chain, failed); c; c = pick(chain, failed)) {
    const o = await ask(run, task, role, c, mk(c));
    if (o.aborted) throw new Cancelled();
    const v = result(o);
    if (v !== undefined) return { value: v, by: c };
    last = `${c.id}: ${o.error ?? 'finished without a result'}`; failed.add(c.id);
  }
  throw new Error(`every model for ${role} failed; last: ${last}`);
}
const oneLiner = (run: Run, task: Task, prompt: string, signal: AbortSignal) =>
  askChain(run, task, 'triage', chainOf(run.config, 'triage'), () => ({ system: 'You write terse, accurate engineering prose.', prompt, tools: [], signal }), o => o.ok && o.text.trim() ? o.text.trim() : undefined).then(r => r.value, () => undefined);

const onTool = (run: Run, task: Task | null, role: string, extra?: (e: Parameters<OnTool>[0]) => void): OnTool => e => { log(run.id, task?.id ?? null, 'tool', { role, ...e }); extra?.(e); };
const onEgress = (run: Run, task: Task | null) => (e: { ok: boolean; target: string; why?: string }) => {
  log(run.id, task?.id ?? null, 'egress', e);
  if (!e.ok && task) setTask(task, { blockedEgress: task.blockedEgress + 1 });
};

// ── runs ─────────────────────────────────────────────────────────────────────────────────────
export async function startRun(input: { repo: string; goal: string; branch?: string; overrides?: unknown; chaos?: Chaos[] }): Promise<Run> {
  const goal = String(input.goal ?? '').trim(); if (!goal) throw new Error('Write a goal first');
  const info = await inspect(String(input.repo ?? '')), branch = input.branch || info.current;
  if (!info.branches.includes(branch)) throw new Error(`No branch "${branch}" in ${info.repo}`);
  const overrides = checkProviders(validateOverrides(input.overrides ?? {})), m = new Mirror(info.repo);
  await repoLock(info.repo).run(() => m.sync());
  const run: Run = { id: id(), created: Date.now(), repo: info.repo, branch, base: await m.tip(branch), goal, status: 'planning', overrides, config: effective(info.repo, overrides), setup: null, gates: [], chaos: input.chaos ?? [] };
  runs.save(run);
  kv.set('repos', [info.repo, ...kv.get<string[]>('repos', []).filter(r => r !== info.repo)].slice(0, 20));
  void plan(run);
  return run;
}

async function plan(run: Run) {
  const ac = new AbortController(); planning.set(run.id, ac);
  let sb: Sandbox | undefined;
  try {
    if (!await dockerReady()) throw new Error('Docker is not running and could not be started');
    const m = new Mirror(run.repo), cfg = run.config;
    sb = await Sandbox.create(cname(run.id + '-plan'), cfg, onEgress(run, null));
    await sb.seed(await m.slice(run.base));
    const d = await detect(sb); check(ac.signal);
    setRun(run, { setup: cfg.setup ?? d.setup, gates: cfg.gates ?? d.gates });
    log(run.id, null, 'status', { text: `Checking the baseline: ${run.gates.map(g => g.name).join(', ') || 'no gates found'}` });
    const baseline: GateResult[] = [];
    if (run.setup) { const s = await sb.gates([{ name: 'setup', cmd: run.setup }]); if (!s[0]!.ok) baseline.push(...s); }
    for (const g of run.gates) baseline.push(...await sb.gates([g], r => log(run.id, null, 'gate', { ...r })));
    await sb.resetTo('HEAD'); check(ac.signal);
    setRun(run, { baseline });

    let accepted: any, ctl: { finish: () => void } | undefined;
    const taskSchema = schema.obj({ id: { type: 'string', description: 'short slug' }, title: schema.str, spec: schema.str, files: { ...schema.strs, description: 'files it will create or change' }, depends_on: schema.strs, acceptance: schema.strs, complexity: { enum: ['low', 'medium', 'high'] } }, ['id', 'title', 'spec', 'files', 'depends_on', 'acceptance', 'complexity']);
    const { by } = await askChain(run, null, 'planner', chainOf(cfg, 'planner'), () => ({
      system: P.plannerSystem, prompt: P.plannerPrompt(run, baseline, d.notes), signal: ac.signal, control: c => { ctl = c; },
      tools: [...sandboxTools(sb!, onTool(run, null, 'planner'), true), submit('submit_plan', 'Submit the final plan.', {
        summary: schema.str, tasks: { type: 'array', items: taskSchema },
        gates: { type: 'array', items: schema.obj({ name: schema.str, cmd: schema.str }, ['name', 'cmd']), description: 'Only when no gates were detected.' },
      }, ['summary', 'tasks'], a => { const bad = validatePlan(a); if (!bad) { accepted = a; ctl?.finish(); } return bad; })],
    }), () => accepted);
    if (!run.gates.length && Array.isArray(accepted.gates)) run.gates = accepted.gates.filter((g: any) => g?.name && g?.cmd).map((g: any) => ({ name: String(g.name), cmd: String(g.cmd) }));
    accepted.tasks.forEach((x: any, ord: number) => tasks.save({ id: `${run.id}-${x.id}`, run: run.id, key: x.id, ord, title: x.title, spec: x.spec, files: x.files, deps: x.depends_on, acceptance: x.acceptance, complexity: x.complexity, status: 'pending', attempts: [], gates: [], reviews: [], flags: [], blockedEgress: 0 }));
    setRun(run, { status: 'running', summary: accepted.summary, planner: by.id });
  } catch (e) {
    if (runs.get(run.id)?.status !== 'cancelled') setRun(run, { status: ac.signal.aborted ? 'cancelled' : 'failed', error: ac.signal.aborted ? undefined : (e as Error).message, ended: Date.now() });
  } finally { await sb?.nuke().catch(() => {}); planning.delete(run.id); pump(); }
}

export function validatePlan(a: any): string | undefined {
  if (!Array.isArray(a?.tasks) || !a.tasks.length) return 'tasks must be a non-empty array';
  if (a.tasks.length > 20) return 'at most 20 subtasks';
  const by = new Map<string, any>();
  for (const t of a.tasks) {
    if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(t?.id ?? '')) return `id "${t?.id}" must be a lowercase slug of at most 31 characters`;
    if (by.has(t.id)) return `duplicate id "${t.id}"`;
    if (typeof t.title !== 'string' || typeof t.spec !== 'string' || t.spec.length < 20) return `${t.id}: title and a self-contained spec are required`;
    for (const k of ['files', 'depends_on', 'acceptance']) if (!Array.isArray(t[k]) || !t[k].every((x: unknown) => typeof x === 'string')) return `${t.id}: ${k} must be a list of strings`;
    if (!['low', 'medium', 'high'].includes(t.complexity)) return `${t.id}: complexity must be low, medium or high`;
    by.set(t.id, t);
  }
  const anc = new Map<string, Set<string>>();
  const up = (k: string, path: string[]): Set<string> | string => {
    if (path.includes(k)) return `dependency cycle: ${[...path, k].join(' → ')}`;
    if (anc.has(k)) return anc.get(k)!;
    const s = new Set<string>();
    for (const d of by.get(k).depends_on) { if (!by.has(d)) return `${k} depends on unknown subtask "${d}"`; const r = up(d, [...path, k]); if (typeof r === 'string') return r; s.add(d); r.forEach(x => s.add(x)); }
    anc.set(k, s); return s;
  };
  for (const k of by.keys()) { const r = up(k, []); if (typeof r === 'string') return r; }
  const list = [...by.values()];
  for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) {
    const x = list[i], y = list[j]; if (anc.get(x.id)!.has(y.id) || anc.get(y.id)!.has(x.id)) continue;
    const shared = x.files.find((f: string) => y.files.includes(f));
    if (shared) return `"${x.id}" and "${y.id}" can run in parallel but both change ${shared}. Combine them, or make one depend on the other`;
  }
}

// ── scheduler ────────────────────────────────────────────────────────────────────────────────
let pumping = false;
export function pump() {
  if (pumping) return; pumping = true;
  try {
    for (const run of runs.list().filter(r => r.status === 'running').reverse()) {
      const ts = tasks.ofRun(run.id), by = new Map(ts.map(t => [t.key, t]));
      for (const t of ts) if (t.status === 'pending') {
        const deps = t.deps.map(d => by.get(d)!);
        const dead = deps.find(d => ['failed', 'nuked', 'blocked'].includes(d.status));
        if (dead) { setTask(t, { status: 'blocked', error: `needs "${dead.title}", which is ${dead.status}` }); continue; }
        if (!deps.every(d => d.status === 'ready' || d.status === 'merged')) continue;
        if (live.size >= run.config.maxParallel) break;
        // This is a desktop, not a server: with work already in flight, wait for memory instead of swapping.
        if (live.size > 0 && freemem() / 1048576 < run.config.minFreeMb) { setTimeout(pump, 10_000); break; }
        launch(run, t);
      }
      settle(run);
    }
  } finally { pumping = false; }
}
function settle(run: Run) {
  const ts = tasks.ofRun(run.id); if (!ts.length || !['running', 'review'].includes(run.status)) return;
  const finished = (s: Task) => ['merged', 'nuked'].includes(s.status), idle = (s: Task) => finished(s) || ['ready', 'failed', 'blocked'].includes(s.status);
  const next = ts.every(finished) ? 'done' : ts.every(idle) ? 'review' : 'running';
  if (next !== run.status) setRun(run, { status: next, ended: next === 'running' ? undefined : Date.now() });
}
const refresh = (runId: string) => { const r = runs.get(runId); if (r && r.status === 'review') settle(r); pump(); };

function launch(run: Run, t: Task, opts: { resume?: string; repair?: string } = {}) {
  const l: Live = { ac: new AbortController(), journal: [], done: Promise.resolve() };
  live.set(t.id, l);
  l.done = pipeline(run, t, l, opts).catch(async e => {
    const cancelled = l.ac.signal.aborted;
    log(run.id, t.id, 'status', { text: cancelled ? 'Stopped' : `Failed: ${e.message}` });
    if (cancelled) { await l.sb?.nuke().catch(() => {}); return; }
    if (l.sb) parked.set(t.id, l.sb);                           // keep the work so a person can retry from it
    setTask(t, { status: 'failed', error: e.message, ended: Date.now() });
  }).finally(() => { live.delete(t.id); refresh(run.id); });
}

/** Base commit for a subtask: the target branch plus every dependency that is not merged yet. */
async function stackedBase(m: Mirror, run: Run, t: Task): Promise<string> {
  let sha = await m.tip(run.branch);
  const by = new Map(tasks.ofRun(run.id).map(x => [x.key, x])), seen = new Set<string>();
  const add = async (k: string) => {
    if (seen.has(k)) return; seen.add(k); const d = by.get(k)!;
    for (const x of d.deps) await add(x);
    if (d.status !== 'merged') sha = await m.commitPatch(sha, patches.get(d.id) ?? '', d.message ?? d.title);
  };
  for (const d of t.deps) await add(d);
  return sha;
}

async function pipeline(run: Run, t: Task, l: Live, opts: { resume?: string; repair?: string }) {
  const cfg = run.config, sig = l.ac.signal, m = new Mirror(run.repo);
  setTask(t, { status: 'preparing', started: t.started ?? Date.now(), error: undefined, ended: undefined });
  let sb = opts.resume ? parked.get(t.id) ?? await Sandbox.attach(opts.resume, cfg, onEgress(run, t)) : undefined;
  parked.delete(t.id);
  if (!sb) {
    const base = await repoLock(run.repo).run(async () => { await m.sync(); return stackedBase(m, run, t); });
    check(sig);
    l.sb = sb = await Sandbox.create(cname(t.id), cfg, onEgress(run, t));
    setTask(t, { base, container: sb.name });
    await sb.seed(await m.slice(base));
    if (run.setup) { log(run.id, t.id, 'status', { text: `Installing: ${run.setup}` }); await sb.sh(run.setup, { timeoutS: 900 }); await sb.resetTo('HEAD'); }
  }
  l.sb = sb; check(sig);

  const esc = chainOf(cfg, 'escalation'), pool = chainOf(cfg, 'worker');
  const turn = pool.length ? t.ord % pool.length : 0;
  const mine = [...pool.slice(turn), ...pool.slice(0, turn)];
  const ladder = [{ role: 'worker', chain: [...mine, ...esc], tries: cfg.maxRetries + 1 }, ...esc.map((_, i) => ({ role: 'escalation', chain: [...esc.slice(i), ...mine], tries: cfg.escalationRetries + 1 }))];
  let level = t.complexity === 'high' && esc.length ? 1 : 0, tries = 0, prev: Candidate | undefined, current: Candidate | undefined;
  let handoff: P.Handoff | null = opts.resume ? { wip: await sb.wipStat(), journal: [], failure: opts.repair, from: opts.repair ? undefined : 'an interrupted session' } : null;
  const failed = new Set<string>();

  for (let n = t.attempts.length + 1, guard = 0; ; n++) {
    if (++guard > 25) throw new Error('too many attempts');
    check(sig);
    const step = ladder[level]!;
    current ??= pick(step.chain, failed, prev?.provider);
    if (!current) throw new Error('every configured model failed; check provider status');
    const at = { n, role: step.role, model: current.id, started: Date.now() } as Task['attempts'][number];
    t.attempts.push(at); setTask(t, { status: 'working' });
    const done = (outcome: string, note?: string) => { at.ended = Date.now(); at.outcome = outcome; at.note = note?.slice(0, 400); setTask(t, {}); };

    const o = await work(run, t, l, sb, step.role, current, handoff);
    if (o.aborted) throw new Cancelled();
    await sb.quiet();
    await sb.checkpoint(`wip: attempt ${n} (${current.id})`);       // work in progress survives whatever happened to the model
    const wip = await sb.wipStat();
    if (!o.ok) {
      done(o.errorKind!, o.error);
      log(run.id, t.id, 'failover', { from: current.id, why: o.errorKind, error: o.error, kept: wip });
      failed.add(current.id); prev = current; current = undefined;
      handoff = { wip, from: prev.id, reason: `That engineer became unavailable (${o.errorKind}).`, journal: l.journal.slice(-15), failure: handoff?.failure };
      continue;
    }

    await drill(run, t, sb, step.role);
    const failure = await verify(run, t, sb, sig, current);
    if (!failure) { done('passed'); await finish(run, t, sb, sig); parked.set(t.id, sb); return; }
    done('rejected', failure);
    void oneLiner(run, t, P.triagePrompt(failure), sig).then(s => { if (s) { at.note = s.slice(0, 300); setTask(t, {}); } });
    handoff = { wip: await sb.wipStat(), failure, journal: l.journal.slice(-10) };
    if (++tries >= step.tries) {
      if (!ladder[level + 1]) throw new Error(`Still failing after every escalation. Last failure:\n${failure.slice(-1500)}`);
      level++; tries = 0; prev = current; current = undefined; failed.clear();
      handoff.from = prev.id; handoff.reason = 'They ran out of retries.';
      log(run.id, t.id, 'escalate', { from: prev.id, to: ladder[level]!.chain[0]!.id, level });
    }
  }
}

async function work(run: Run, t: Task, l: Live, sb: Sandbox, role: string, c: Candidate, h: P.Handoff | null): Promise<Outcome> {
  let ctl: Parameters<NonNullable<BrainOpts['control']>>[0] | undefined, writes = 0;
  const fault = run.chaos.find(x => (x.kind === 'rate_limit' || x.kind === 'crash') && (x.times ?? 1) > 0 && (!x.task || x.task === t.key) && (!x.provider || x.provider === c.provider));
  const tools: Tool[] = [...sandboxTools(sb, onTool(run, t, role, e => {
    l.journal.push(`${e.tool} ${e.arg.replace(/\s+/g, ' ').slice(0, 160)} → exit ${e.code}`);
    if (fault && e.write && e.code === 0 && ++writes === (fault.afterWrites ?? 1)) {
      fault.times = (fault.times ?? 1) - 1; runs.save(run);
      log(run.id, t.id, 'drill', { text: `Injected ${fault.kind} into ${c.id} after ${writes} file write(s)` });
      ctl?.fail(fault.kind as 'rate_limit' | 'crash', fault.kind === 'rate_limit' ? 'HTTP 429 rate limit (injected drill)' : 'process killed (injected drill)');
    }
  })), submit('submit_work', 'Call once when the subtask is complete and the gates pass.', { summary: schema.str }, ['summary'], () => { ctl?.finish(); })];
  return ask(run, t, role, c, { system: P.workerSystem, prompt: P.workerPrompt(run, t, h), tools, signal: l.ac.signal, control: x => { ctl = x; } });
}
/** Failure drill: runs a sabotage command in the sandbox before the gates, to prove the repair loop on a real failure. */
async function drill(run: Run, t: Task, sb: Sandbox, role: string) {
  const c = run.chaos.find(x => x.kind === 'break' && (x.times ?? 1) > 0 && (!x.task || x.task === t.key));
  if (!c || role !== 'worker') return;
  c.times = (c.times ?? 1) - 1; runs.save(run);
  const r = await sb.sh(c.command ?? 'true');
  log(run.id, t.id, 'drill', { text: `Sabotaged the build: ${c.command} (exit ${r.code})` });
}

/** Gates, then review. Returns the exact failure to feed back, or nothing when the work may reach a person. */
async function verify(run: Run, t: Task, sb: Sandbox, sig: AbortSignal, author: Candidate): Promise<string | undefined> {
  setTask(t, { status: 'gating', gates: [] });
  const head = (await sb.checkpoint('work')).out.trim().split('\n').pop()!;
  const patch = await sb.patch();
  if (!patch.trim()) return 'There are no changes in the repository. The subtask is not done.';
  if (patch.length > 5_000_000) return 'The diff is larger than 5 MB. Remove generated or vendored files and add them to .gitignore.';
  const seen = (g: GateResult) => { t.gates.push(g); setTask(t, {}); log(run.id, t.id, 'gate', { ...g }); };
  const res = await sb.gates([...(run.setup ? [{ name: 'setup', cmd: run.setup, timeoutS: 900 }] : []), ...run.gates], seen);
  check(sig);
  const bad = res.find(g => !g.ok);
  await sb.quiet(); await sb.resetTo(head);
  if (bad) return P.gateFailure(bad);

  setTask(t, { status: 'reviewing', flags: riskFlags(patch), stat: patchStat(patch), reviews: [] });
  patches.set(t.id, patch);
  const families = new Set(t.attempts.map(a => parseCandidate(a.model).family));   // everyone whose work may be in the diff
  const first = await review(run, t, sb, sig, 'reviewer', chainOf(run.config, 'reviewer'), patch);
  t.reviews.push(first); setTask(t, {});
  // A reviewer from the author's own family is not independent, so such work gets a second, cross-vendor pass.
  const cross = chainOf(run.config, 'crossReviewer'), strict = cross.filter(c => !families.has(c.family));
  const other = strict.length ? strict : cross.filter(c => c.family !== author.family);
  if (first.verdict === 'approve' && families.has(first.family) && other.length) { t.reviews.push(await review(run, t, sb, sig, 'crossReviewer', other, patch)); setTask(t, {}); }
  await sb.quiet(); await sb.resetTo(head);
  const no = t.reviews.find(r => r.verdict !== 'approve');
  return no && P.reviewFailure(no);
}

async function review(run: Run, t: Task, sb: Sandbox, sig: AbortSignal, role: string, chain: Candidate[], patch: string): Promise<Review> {
  let got: any, ctl: { finish: () => void } | undefined;
  const { by } = await askChain(run, t, role, chain, () => ({
    system: P.reviewerSystem, prompt: P.reviewerPrompt(run, t, patch), signal: sig, control: c => { ctl = c; },
    tools: [...sandboxTools(sb, onTool(run, t, role), true), submit('submit_review', 'Submit the review verdict.', {
      verdict: { enum: ['approve', 'request_changes'] }, summary: schema.str,
      issues: { type: 'array', items: schema.obj({ severity: { enum: ['blocker', 'major', 'minor'] }, file: schema.str, line: schema.num, detail: schema.str }, ['severity', 'detail']) },
    }, ['verdict', 'summary', 'issues'], a => {
      if (!['approve', 'request_changes'].includes(a.verdict) || typeof a.summary !== 'string' || !Array.isArray(a.issues)) return 'verdict, summary and issues are required';
      // Not every CLI enforces nested schemas, so an incomplete issue is sent back rather than shown to a person.
      const partial = a.issues.findIndex((i: any) => !['blocker', 'major', 'minor'].includes(i?.severity) || typeof i.detail !== 'string' || !i.detail.trim());
      if (partial >= 0) return `issues[${partial}] needs "severity" (blocker, major or minor) and a non-empty "detail" string describing the problem`;
      const serious = a.issues.some((i: any) => i.severity !== 'minor');
      if (a.verdict === 'approve' && serious) return 'you approved but listed a blocker or major issue; request changes or lower the severity';
      if (a.verdict === 'request_changes' && !serious) return 'request_changes needs at least one blocker or major issue; otherwise approve';
      got = a; ctl?.finish();
    })],
  }), () => got);
  const rv: Review = { by: by.id, family: by.family, verdict: got.verdict, summary: got.summary, issues: got.issues };
  log(run.id, t.id, 'review', { ...rv });
  return rv;
}

async function finish(run: Run, t: Task, sb: Sandbox, sig: AbortSignal) {
  const msg = await oneLiner(run, t, P.commitPrompt(t, patches.get(t.id)!), sig);
  check(sig);
  setTask(t, { status: 'ready', ended: Date.now(), message: msg?.replace(/^```\w*\n|\n```$/g, '').slice(0, 2000) ?? t.title });
  log(run.id, t.id, 'status', { text: 'Ready to merge' });
}

// ── human actions ────────────────────────────────────────────────────────────────────────────
const need = (tid: string) => { const t = tasks.get(tid); if (!t) throw new Error('No such subtask'); return { t, run: runs.get(t.run)! }; };

/** Rebuilds the patch on the current branch tip, re-verifies it in a fresh container, then fast-forwards. */
export async function mergeTask(tid: string) {
  const { t, run } = need(tid);
  if (t.status !== 'ready') throw new Error(`Only ready subtasks can merge; this one is ${t.status}`);
  const open = tasks.ofRun(run.id).filter(x => t.deps.includes(x.key) && x.status !== 'merged');
  const gone = open.find(x => x.status === 'nuked');
  if (gone) throw new Error(`This builds on "${gone.title}", which was destroyed. Rerun that subtask or destroy this one too`);
  if (open.length) throw new Error(`Merge "${open[0]!.title}" first; this builds on it`);
  setTask(t, { status: 'merging' });
  return repoLock(run.repo).run(async () => {
    const m = new Mirror(run.repo); let fresh: Sandbox | undefined;
    try {
      await m.sync();
      const tip = await m.tip(run.branch);
      const by = [...new Set(t.attempts.filter(a => a.outcome === 'passed' || a.outcome === 'rejected').map(a => a.model))].join(', ');
      const commit = await m.commitPatch(tip, patches.get(t.id)!, `${t.message ?? t.title}\n\nAgent-Models: ${by}\nReviewed-By-Model: ${t.reviews.map(r => r.by).join(', ')}\n`);
      log(run.id, t.id, 'status', { text: `Verifying the merged result on ${run.branch} in a fresh container` });
      fresh = await Sandbox.create(cname(t.id + '-merge'), run.config, onEgress(run, t));
      await fresh.seed(await m.slice(commit));
      const res = await fresh.gates([...(run.setup ? [{ name: 'setup', cmd: run.setup, timeoutS: 900 }] : []), ...run.gates], g => log(run.id, t.id, 'gate', { ...g, name: `merge: ${g.name}` }));
      const bad = res.find(g => !g.ok);
      if (bad) return repair(run, t, m, tip, `Your change passed alone but breaks on top of the current ${run.branch}, which has moved.\n${P.gateFailure(bad)}`, commit);
      await m.publish(run.branch, tip, commit);
      log(run.id, t.id, 'status', { text: `Merged into ${run.branch} as ${commit.slice(0, 10)}` });
      await teardown(t);
      setTask(t, { status: 'merged', mergedAs: commit, container: undefined });
      return { merged: commit };
    } catch (e) {
      if (e instanceof Conflict) return repair(run, t, m, await m.tip(run.branch), `Your change no longer applies to ${run.branch}, which has moved. Your version is saved at /tmp/previous.patch and is NOT applied. Redo the change on the current code.\n${e.message}`);
      setTask(t, { status: 'ready', error: (e as Error).message }); throw e;
    } finally { await fresh?.nuke().catch(() => {}); refresh(run.id); }
  });
}
/** A merge that conflicts or breaks goes back through the same loop on the new tip instead of to the user. */
async function repair(run: Run, t: Task, m: Mirror, tip: string, why: string, commit?: string) {
  log(run.id, t.id, 'status', { text: 'The branch moved; sending the subtask back for repair' });
  await teardown(t);
  const sb = await Sandbox.create(cname(t.id), run.config, onEgress(run, t));
  await sb.seed(await m.slice(commit ?? tip));
  if (commit) await sb.sh('git tag -f uao-base HEAD~1');
  await sb.sh('cat > /tmp/previous.patch', { input: patches.get(t.id)! });
  if (run.setup) { await sb.sh(run.setup, { timeoutS: 900 }); await sb.resetTo('HEAD'); }
  parked.set(t.id, sb); setTask(t, { base: tip, container: sb.name });
  if (run.status !== 'running') setRun(run, { status: 'running', ended: undefined });
  launch(run, t, { resume: sb.name, repair: why });
  return { repairing: true };
}
async function teardown(t: Task) {
  const sb = parked.get(t.id); parked.delete(t.id);
  if (sb) await sb.nuke(); else await destroy(cname(t.id));
}
/** Stops the brain, deletes the container, its network and the stored patch. Nothing ever reached the repository. */
export async function nukeTask(tid: string) {
  const { t, run } = need(tid);
  if (t.status === 'merged' || t.status === 'merging') throw new Error(`This subtask is ${t.status}`);
  const l = live.get(tid);
  if (l) { l.ac.abort(); await l.done; }
  await teardown(t); patches.del(tid);
  const last = t.attempts.at(-1); if (last && !last.ended) Object.assign(last, { ended: Date.now(), outcome: 'destroyed' });
  setTask(t, { status: 'nuked', container: undefined, error: undefined, ended: Date.now() });
  log(run.id, tid, 'status', { text: 'Sandbox destroyed' });
  refresh(run.id); return { nuked: true };
}
export async function retryTask(tid: string, note?: string) {
  const { t, run } = need(tid);
  if (!['failed', 'ready', 'blocked', 'nuked'].includes(t.status)) throw new Error(`This subtask is ${t.status}`);
  run.config = effective(run.repo, run.overrides);               // pick up role changes made since
  setRun(run, { status: 'running', ended: undefined });
  const why = note?.trim() ? `The person reviewing asked for this:\n${note.trim()}` : t.error;
  // The reviewer judges against the spec, so a person's request has to become part of it.
  if (note?.trim()) setTask(t, { spec: `${t.spec}\n\nADDED BY THE PERSON REVIEWING\n${note.trim()}` });
  if (parked.has(tid)) launch(run, t, { resume: t.container, repair: why });
  else { setTask(t, { status: 'pending', error: undefined, attempts: t.status === 'nuked' ? [] : t.attempts }); pump(); }
  return { ok: true };
}
export async function mergeAll(runId: string) {
  const out: Record<string, unknown> = {};
  for (let again = true; again;) {
    again = false;
    const ts = tasks.ofRun(runId), merged = new Set(ts.filter(t => t.status === 'merged').map(t => t.key));
    const t = ts.find(x => x.status === 'ready' && !(x.id in out) && x.deps.every(d => merged.has(d)));
    if (t) { again = true; out[t.id] = await mergeTask(t.id).catch(e => ({ error: e.message })); }
  }
  return out;
}
export async function cancelRun(runId: string) {
  const run = runs.get(runId); if (!run) throw new Error('No such run');
  setRun(run, { status: 'cancelled', ended: Date.now() });
  planning.get(runId)?.abort();
  await Promise.all(tasks.ofRun(runId).filter(t => !['merged', 'merging', 'nuked'].includes(t.status)).map(t => nukeTask(t.id)));
  return { ok: true };
}

// ── start-up reconciliation ──────────────────────────────────────────────────────────────────
export async function recover() {
  for (const f of ['tmp', 'brains']) for (const x of readdirSync(join(HOME, f))) rmSync(join(HOME, f, x), { recursive: true, force: true });
  void forgetLeftovers();
  const open = runs.list(500).filter(r => ['planning', 'running', 'review'].includes(r.status));
  if (!await dockerReady(open.length > 0)) return;
  const have = new Set((await inventory()).containers), keep = new Set<string>();
  for (const run of open) {
    if (run.status === 'planning') { void plan(run); continue; }
    for (const t of tasks.ofRun(run.id)) {
      const exists = have.has(cname(t.id)); if (exists) keep.add(cname(t.id));
      if (['preparing', 'working', 'gating', 'reviewing'].includes(t.status)) {
        // The sandbox outlived the crash, so the subtask continues from its last file on disk.
        if (exists && t.attempts.length) { const last = t.attempts.at(-1)!; last.outcome ??= 'interrupted'; last.ended ??= Date.now(); launch(run, t, { resume: cname(t.id) }); } else setTask(t, { status: 'pending' });
      } else if (['ready', 'failed', 'merging'].includes(t.status)) {
        if (t.status === 'merging') setTask(t, { status: 'ready' });
        if (exists) parked.set(t.id, await Sandbox.attach(cname(t.id), run.config, onEgress(run, t)));
      }
    }
  }
  const inv = await inventory();
  await Promise.all([...new Set([...inv.containers, ...inv.networks])].filter(n => !keep.has(n) && ![...planning.keys()].some(k => n === cname(k + '-plan'))).map(destroy));
  pump();
}
