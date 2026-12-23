// Sole egress for every sandbox. Two doors, both logged:
//  1. Read-only registry mirrors (GET/HEAD only, no client headers forwarded beyond accept) on fixed ports.
//  2. An HTTPS CONNECT proxy that is closed unless the project lists a host in egressAllow.
import http from 'node:http';
import net from 'node:net';
import dns from 'node:dns/promises';
import fs from 'node:fs';

const POLICY = '/tmp/policy.json';                       // { "<sandbox ip>": ["host", ...] }, written via docker exec only
const policy = () => { try { return JSON.parse(fs.readFileSync(POLICY, 'utf8')); } catch { return {}; } };
const ip = s => (s.remoteAddress ?? '').replace('::ffff:', '');
const log = o => console.log(JSON.stringify({ t: Date.now(), ...o }));
const isPrivate = a => net.isIPv6(a) ? !/^2|^3/.test(a)
  : /^(0|10|127|169\.254|192\.168|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])|172\.(1[6-9]|2\d|3[01])|22[4-9]|2[3-5]\d)\./.test(a);

const MIRRORS = {
  4873: { name: 'npm',  route: () => 'https://registry.npmjs.org' },
  3141: { name: 'pypi', route: p => p.startsWith('/packages/') ? 'https://files.pythonhosted.org' : 'https://pypi.org',
          rewrite: (b, self) => b.replaceAll('https://files.pythonhosted.org', self), when: /html|json/ },
  3142: { name: 'crates', route: p => p.startsWith('/crates/') ? 'https://static.crates.io' : 'https://index.crates.io',
          fixed: { '/config.json': self => JSON.stringify({ dl: `${self}/crates/{crate}/{crate}-{version}.crate` }) } },
  3143: { name: 'go', route: () => 'https://proxy.golang.org' },
};

for (const [port, m] of Object.entries(MIRRORS)) {
  http.createServer(async (req, res) => {
    const src = ip(req.socket), self = `http://${req.headers.host}`;
    const deny = (code, why) => { log({ src, kind: 'mirror', ok: false, target: m.name + req.url, why }); res.writeHead(code).end(why + '\n'); };
    try {
      if (req.method !== 'GET' && req.method !== 'HEAD') return deny(403, `blocked by uao: ${m.name} mirror is read-only`);
      if (req.url.length > 600 || !req.url.startsWith('/')) return deny(414, 'blocked by uao: bad url');
      if (m.fixed?.[req.url]) return res.writeHead(200, { 'content-type': 'application/json' }).end(m.fixed[req.url](self));
      const base = m.route(req.url), url = new URL(base + req.url);
      if (url.origin !== base) return deny(400, 'blocked by uao: bad url');
      const r = await fetch(url, { method: req.method, headers: { accept: req.headers.accept ?? '*/*', 'user-agent': 'registry-mirror' }, signal: AbortSignal.timeout(120_000) });
      const type = r.headers.get('content-type') ?? 'application/octet-stream';
      log({ src, kind: 'mirror', ok: r.ok, target: m.name + url.pathname });
      const h = { 'content-type': type }; const etag = r.headers.get('etag'); if (etag) h.etag = etag;
      if (m.rewrite && m.when.test(type)) return res.writeHead(r.status, h).end(m.rewrite(await r.text(), self));
      res.writeHead(r.status, h);
      if (r.body) for await (const c of r.body) if (!res.write(c)) await new Promise(k => res.once('drain', k));
      res.end();
    } catch (e) { if (!res.headersSent) deny(502, 'mirror error: ' + e.message); else res.destroy(); }
  }).listen(+port, '0.0.0.0');
}

const proxy = http.createServer((req, res) => {
  log({ src: ip(req.socket), kind: 'http', ok: false, target: String(req.url).slice(0, 200), why: 'plain http is never proxied' });
  res.writeHead(403).end('blocked by uao egress policy\n');
});
proxy.on('connect', async (req, sock, head) => {
  const src = ip(sock), [host, port] = String(req.url).split(':');
  sock.on('error', () => {});
  const deny = why => { log({ src, kind: 'connect', ok: false, target: req.url, why }); sock.end('HTTP/1.1 403 Blocked-By-UAO\r\n\r\n'); };
  const allow = policy()[src] ?? [];
  if (port !== '443' || !allow.some(a => host === a || (a.startsWith('*.') && host.endsWith(a.slice(1))))) return deny('host not in allowlist');
  try {
    const { address } = await dns.lookup(host);
    if (isPrivate(address)) return deny('resolves to a private address');
    const up = net.connect(443, address, () => { log({ src, kind: 'connect', ok: true, target: req.url }); sock.write('HTTP/1.1 200 OK\r\n\r\n'); up.write(head); up.pipe(sock); sock.pipe(up); });
    up.on('error', () => sock.destroy()); sock.on('close', () => up.destroy());
  } catch (e) { deny(e.message); }
});
proxy.listen(8888, '0.0.0.0', () => log({ kind: 'ready' }));
