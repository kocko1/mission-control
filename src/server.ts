import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { freemem, homedir } from 'node:os';
import { join } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { DEFAULTS, HOME, PORT, ROLES } from './config.ts';
import { emit, events, kv, patches, runs, subscribe, tasks, usage } from './db.ts';
import { catalog, stopBrains } from './brains.ts';
import { inspect } from './git.ts';
import { dockerReady, inventory, stopGateway } from './sandbox.ts';
import { exec } from './proc.ts';
import * as conns from './connections.ts';
import * as engine from './engine.ts';

const tokenFile = join(HOME, 'token');
if (!existsSync(tokenFile)) writeFileSync(tokenFile, crypto.randomUUID().replaceAll('-', ''), { mode: 0o600 });
const TOKEN = readFileSync(tokenFile, 'utf8').trim();
const same = (a: string) => a.length === TOKEN.length && timingSafeEqual(Buffer.from(a), Buffer.from(TOKEN));

let models = kv.get<Awaited<ReturnType<typeof catalog>> | null>('models', null);   // last known, until the CLIs answer
let docker = true;
const watchDocker = async () => { docker = await dockerReady(false); setTimeout(watchDocker, 20_000); };   // asking Docker takes hundreds of ms, so never per request
const loadModels = async () => { models = await catalog(); kv.set('models', models); publishModels(); };
const publishModels = () => models && emit({ type: 'models', models: { ...models, ...conns.catalog() }, connections: conns.list() });

function knownRepos(): string[] {
  const found = new Set(kv.get<string[]>('repos', []).filter(r => existsSync(r)));
  for (const root of [join(homedir(), 'Desktop'), join(homedir(), 'Documents'), join(homedir(), 'Projects')]) {
    try { for (const d of readdirSync(root, { withFileTypes: true })) if (d.isDirectory() && existsSync(join(root, d.name, '.git'))) found.add(join(root, d.name)); } catch { /* folder absent */ }
  }
  return [...found];
}
const state = () => ({
  runs: runs.list().map(r => ({ ...r, tasks: tasks.ofRun(r.id) })), usage: usage.summary(), models: models && { ...models, ...conns.catalog() }, connections: conns.list(), cooldowns: engine.cooldowns(), roles: ROLES,
  defaults: DEFAULTS, config: engine.effective(), overrides: engine.globalConfig(), repos: knownRepos(), lastRepo: kv.get<string[]>('repos', []).find(r => existsSync(r)) ?? null, activity: engine.activity(), freeMb: Math.round(freemem() / 1048576), docker, phone: links[1] ?? null,
});

const json = (v: unknown, status = 200) => Response.json(v, { status, headers: { 'cache-control': 'no-store' } });
type Handler = (m: string[], body: any, url: URL) => unknown;
const routes: [string, RegExp, Handler][] = [
  ['GET', /^\/api\/state$/, state],
  ['GET', /^\/api\/repo$/, (_, __, u) => inspect(u.searchParams.get('path') ?? '').then(i => ({ ...i, config: engine.projectConfig(i.repo), effective: engine.effective(i.repo) }))],
  ['GET', /^\/api\/runs\/([\w-]+)\/events$/, m => events(m[1]!, null)],
  ['GET', /^\/api\/tasks\/([\w-]+)$/, m => { const t = tasks.get(m[1]!); if (!t) throw new Error('No such subtask'); return { task: t, patch: patches.get(t.id) ?? '', events: events(t.run, t.id) }; }],
  ['GET', /^\/api\/inventory$/, inventory],
  ['POST', /^\/api\/runs$/, (_, b) => engine.startRun(b)],
  ['POST', /^\/api\/runs\/([\w-]+)\/merge-all$/, m => engine.mergeAll(m[1]!)],
  ['POST', /^\/api\/runs\/([\w-]+)\/cancel$/, m => engine.cancelRun(m[1]!)],
  ['POST', /^\/api\/tasks\/([\w-]+)\/merge$/, m => engine.mergeTask(m[1]!)],
  ['POST', /^\/api\/tasks\/([\w-]+)\/nuke$/, m => engine.nukeTask(m[1]!)],
  ['POST', /^\/api\/tasks\/([\w-]+)\/retry$/, (m, b) => engine.retryTask(m[1]!, b?.note)],
  ['PUT', /^\/api\/config$/, (_, b) => { engine.setGlobal(b); return { config: engine.effective(), overrides: engine.globalConfig() }; }],
  ['PUT', /^\/api\/project$/, async (_, b) => { const i = await inspect(b.repo); engine.setProject(i.repo, b.config); return { effective: engine.effective(i.repo) }; }],
  ['POST', /^\/api\/connections$/, async (_, b) => { const c = await conns.save(b); publishModels(); return c; }],
  ['DELETE', /^\/api\/connections\/([\w-]+)$/, async m => { await conns.remove(m[1]!); publishModels(); }],
  ['POST', /^\/api\/models\/refresh$/, async () => { await loadModels(); return models; }],
];

const UI = join(import.meta.dir, '..', 'ui');
const FILES: Record<string, string> = { '/': 'index.html', '/app.js': 'app.js', '/style.css': 'style.css', '/manifest.json': 'manifest.json', '/icon.svg': 'icon.svg' };
const HEADERS = { 'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'", 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': 'no-cache' };

function serve(hostname: string) {
  const hosts = new Set([`${hostname}:${PORT}`, `localhost:${PORT}`]);
  return Bun.serve({
    hostname, port: PORT, idleTimeout: 0,
    async fetch(req, srv) {
      srv.timeout(req, 0);
      const url = new URL(req.url), origin = req.headers.get('origin');
      // Host pinning stops DNS rebinding; origin pinning plus a strict cookie stops cross-site requests.
      if (!hosts.has(req.headers.get('host') ?? '') && !/^[\w-]+(\.[\w-]+)*\.ts\.net(:\d+)?$/.test(req.headers.get('host') ?? '')) return new Response('bad host', { status: 421 });
      if (origin && new URL(origin).host !== req.headers.get('host')) return new Response('bad origin', { status: 403 });
      const key = url.searchParams.get('key');
      const grant = { 'set-cookie': `uao=${TOKEN}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000` };
      if (url.pathname === '/' && key && same(key)) return new Response(null, { status: 302, headers: { location: '/', ...grant } });
      const cookie = /(?:^|;\s*)uao=([\w-]+)/.exec(req.headers.get('cookie') ?? '')?.[1] ?? req.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
      const authed = same(cookie);
      if (FILES[url.pathname]) {
        // A browser on this PC signs in by itself: it could read the token file anyway. Anything else needs the private link.
        if (!authed && url.pathname === '/' && hostname === '127.0.0.1' && [`127.0.0.1:${PORT}`, `localhost:${PORT}`].includes(req.headers.get('host')!)) return new Response(Bun.file(join(UI, 'index.html')), { headers: { ...HEADERS, ...grant } });
        if (!authed && url.pathname === '/') return new Response('<!doctype html><meta name=viewport content="width=device-width"><title>Mission Control</title><body style="background:#000;color:#bbb;font:16px system-ui;padding:2rem">Open the private link printed when Mission Control started, or run <code>bun src/server.ts link</code>.', { status: 401, headers: { 'content-type': 'text/html' } });
        return new Response(Bun.file(join(UI, FILES[url.pathname]!)), { headers: HEADERS });
      }
      if (!authed) return json({ error: 'Not signed in' }, 401);
      if (url.pathname === '/api/stream') {
        let off = () => {}, beat: Timer;
        return new Response(new ReadableStream({
          start(c) {
            const send = (s: string) => { try { c.enqueue(new TextEncoder().encode(s)); } catch { off(); clearInterval(beat); } };
            send('retry: 1500\n\n'); off = subscribe(e => send(`data: ${JSON.stringify(e)}\n\n`)); beat = setInterval(() => send(': \n\n'), 15_000);
          }, cancel() { off(); clearInterval(beat); },
        }), { headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } });
      }
      for (const [method, re, h] of routes) {
        const m = re.exec(url.pathname); if (!m || method !== req.method) continue;
        try { return json(await h(m, req.method === 'GET' ? null : await req.json().catch(() => ({})), url) ?? { ok: true }); }
        catch (e) { return json({ error: (e as Error).message }, 400); }
      }
      return json({ error: 'Not found' }, 404);
    },
  });
}

const hosts = ['127.0.0.1'];
if (process.env.UAO_BIND !== 'local') { const ip = (await exec(['tailscale', 'ip', '-4'], { timeoutMs: 5000 }).catch(() => ({ code: 1, out: '' }))).out.trim().split('\n')[0]; if (ip && /^100\./.test(ip)) hosts.push(ip); }
const links = hosts.map(h => `http://${h}:${PORT}/?key=${TOKEN}`);
if (process.argv[2] === 'link') { console.log(links.join('\n')); process.exit(0); }

const servers = hosts.flatMap(h => { try { return [serve(h)]; } catch (e) { if (h === '127.0.0.1') throw e; console.error(`Could not listen on ${h}: ${(e as Error).message}`); return []; } });
console.log(`Mission Control: ${servers.map(s => `http://${s.hostname}:${PORT}/`).join('  ')}\nRun "bun src/server.ts link" for the sign-in link.`);
void loadModels(); void watchDocker();
void engine.recover().catch(e => console.error('recovery failed:', e.message));

let closing = false;
const close = async () => { if (closing) return; closing = true; stopBrains(); for (const s of servers) s.stop(true); const a = engine.activity(); if (!a.working && !a.parked) await stopGateway(); process.exit(0); };
process.on('SIGINT', close); process.on('SIGTERM', close);
process.on('unhandledRejection', e => console.error('unhandled:', e));
