import { INSTANCE, PROVIDERS, type Overrides } from './config.ts';
import { kv } from './db.ts';

/**
 * Providers reached with an API key instead of a signed-in CLI. The key lives in the operating system's credential
 * store (Credential Manager, Keychain, libsecret). It is write-only here: no response, log or sandbox ever contains it.
 */
export type ConnType = 'claude' | 'gemini' | 'openai' | 'anthropic';
export interface Connection { id: string; name: string; type: ConnType; baseUrl: string; models: string[]; listed: boolean; hasKey: boolean }
const FIXED: Partial<Record<ConnType, string>> = { claude: 'https://api.anthropic.com', gemini: 'https://generativelanguage.googleapis.com/v1beta' };
const SERVICE = `mission-control-${INSTANCE}`;

export const list = () => kv.get<Connection[]>('connections', []);
export const get = (id: string) => list().find(c => c.id === id);
export const keyOf = (id: string) => Bun.secrets.get({ service: SERVICE, name: id });
export const redact = (text: string, key: string | null) => key && key.length > 5 ? text.replaceAll(key, '•••') : text;

export const headers = (type: ConnType, key: string | null): Record<string, string> => ({
  'content-type': 'application/json',
  ...(type === 'claude' || type === 'anthropic' ? { 'anthropic-version': '2023-06-01' } : {}),
  ...(!key ? {} : type === 'claude' ? { 'x-api-key': key } : type === 'gemini' ? { 'x-goog-api-key': key }
    : type === 'anthropic' ? { 'x-api-key': key, authorization: `Bearer ${key}` } : { authorization: `Bearer ${key}` }),
});

const PRIVATE = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|\[::1\])|\.(local|localhost|ts\.net)$/;
function cleanUrl(raw: string): string {
  let u: URL; try { u = new URL(raw.trim()); } catch { throw new Error('Enter a full address, such as https://example.com/v1'); }
  if (u.username || u.password || u.search) throw new Error('Put the key in the key field, not in the address');
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && PRIVATE.test(u.hostname))) throw new Error('Use https. Plain http is only allowed for this PC or your private network');
  return (u.origin + u.pathname).replace(/\/+$/, '').replace(/\/(chat\/completions|messages|models)$/, '');
}

async function fetchModels(type: ConnType, baseUrl: string, key: string | null): Promise<{ status: number; models: string[]; error?: string }> {
  const url = type === 'gemini' ? `${baseUrl}/models?pageSize=1000` : type === 'openai' ? `${baseUrl}/models` : `${baseUrl}/v1/models?limit=1000`;
  let r: Response;
  // Redirects are refused so a key can never be forwarded to another host.
  try { r = await fetch(url, { headers: headers(type, key), redirect: 'error', signal: AbortSignal.timeout(15_000) }); }
  catch (e) { return { status: 0, models: [], error: (e as Error).message }; }
  const text = await r.text(); let j: any; try { j = JSON.parse(text); } catch { return { status: r.ok ? 404 : r.status, models: [], error: 'the reply was not JSON' }; }
  if (!r.ok) return { status: r.status, models: [], error: redact(String(j?.error?.message ?? j?.message ?? text), key).slice(0, 300) };
  const models: string[] = type === 'gemini' ? (j.models ?? []).filter((m: any) => m.supportedGenerationMethods?.includes('generateContent')).map((m: any) => String(m.name).replace(/^models\//, ''))
    : (j.data ?? []).map((m: any) => String(m.id));
  return { status: 200, models: models.filter(m => MODEL.test(m)) };
}
export const MODEL = /^[\w./:-]{1,120}$/;

export async function save(b: any): Promise<Connection> {
  const old = b?.id ? get(String(b.id)) : undefined;
  if (b?.id && !old) throw new Error('That connection no longer exists');
  const type = (old?.type ?? b?.type) as ConnType, name = String(b?.name ?? old?.name ?? '').trim();
  if (!['claude', 'gemini', 'openai', 'anthropic'].includes(type)) throw new Error('Choose a provider');
  if (!name || name.length > 40) throw new Error('Give it a name of up to 40 characters');
  let baseUrl = FIXED[type] ?? cleanUrl(String(b.baseUrl || old?.baseUrl || ''));
  // A stored key belongs to the address it was entered for; pointing the connection elsewhere must not send it there.
  const typed = String(b.key ?? '').trim();
  if (old && !typed && old.hasKey && new URL(baseUrl).origin !== new URL(old.baseUrl).origin) throw new Error('The address changed, so enter the key again');
  if (/\s/.test(typed)) throw new Error('The key contains a space or line break');
  const key = typed || (old ? await keyOf(old.id) : null);
  if (!key && FIXED[type]) throw new Error('Enter an API key');

  const wanted: string[] = (Array.isArray(b.models) ? b.models : String(b.models ?? '').split(/[\s,]+/)).map(String).filter(Boolean);
  const wrong = wanted.find((m: string) => !MODEL.test(m)); if (wrong) throw new Error(`"${wrong}" is not a valid model name`);
  if (type === 'anthropic') baseUrl = baseUrl.replace(/\/v1$/, '');
  let found = await fetchModels(type, baseUrl, key);
  if (type === 'openai' && found.status !== 200 && found.status !== 401 && found.status !== 403 && !/\/v\d/.test(baseUrl)) {
    const v1 = await fetchModels(type, baseUrl + '/v1', key); if (v1.status === 200) { found = v1; baseUrl += '/v1'; }
  }
  if (found.status === 0) throw new Error(`Could not reach ${new URL(baseUrl).host}: ${found.error}`);
  if (found.status === 401 || found.status === 403 || /api.?key not valid|invalid.{0,10}api.?key/i.test(found.error ?? '')) throw new Error(`${name} rejected the key: ${found.error}`);
  if (FIXED[type] && found.status !== 200) throw new Error(`${name} answered ${found.status}: ${found.error}`);
  // Some gateways have no model list. Then the names have to come from the person.
  const models = [...new Set(wanted.length ? wanted : found.models)].sort();
  if (!models.length) throw new Error('This address does not list its models, so enter the model names you want to use');

  const all = list(), base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'api';
  let id = old?.id ?? base;
  if (!old) for (let n = 2; (PROVIDERS as readonly string[]).includes(id) || /^\d/.test(id) || all.some(c => c.id === id); n++) id = `${/^\d/.test(base) ? 'api-' + base : base}-${n}`;
  if (typed) await Bun.secrets.set({ service: SERVICE, name: id, value: typed });
  const c: Connection = { id, name, type, baseUrl, models, listed: !wanted.length, hasKey: !!key };
  kv.set('connections', old ? all.map(x => x.id === id ? c : x) : [...all, c]);
  return c;
}

const uses = (o: Overrides, id: string) => Object.values(o.roles ?? {}).some(l => l?.some(m => m.startsWith(id + ':')));
export async function remove(id: string) {
  if (!get(id)) throw new Error('That connection no longer exists');
  const where = kv.entries<Overrides>('config').concat(kv.entries<Overrides>('project:')).find(([, v]) => uses(v, id));
  if (where) throw new Error(`Still used by ${where[0] === 'config' ? 'the settings for all repositories' : where[0].slice(8)}. Choose other models there first`);
  await Bun.secrets.delete({ service: SERVICE, name: id });
  kv.set('connections', list().filter(c => c.id !== id));
}
/** Rejects a role that names a provider which does not exist, at the moment it is saved rather than mid-run. */
export function checkProviders(o: Overrides): Overrides {
  for (const l of Object.values(o.roles ?? {})) for (const m of l ?? []) { const p = m.split(':')[0]!; if (!(PROVIDERS as readonly string[]).includes(p) && !get(p)) throw new Error(`No provider named "${p}"`); }
  return o;
}
export const catalog = () => Object.fromEntries(list().map(c => [c.id, { ready: true, name: c.name, models: c.models.map(m => `${c.id}:${m}`) }]));
