import { homedir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';

export const HOME = process.env.UAO_HOME ?? join(homedir(), '.uao');
export const PORT = Number(process.env.UAO_PORT ?? 4600);
/** Separates containers of parallel installs (tests, second instance) so neither reaps the other's sandboxes. */
export const INSTANCE = process.env.UAO_INSTANCE ?? 'main';
for (const d of ['', 'brains', 'repos', 'tmp']) mkdirSync(join(HOME, d), { recursive: true });

export const ROLES = ['planner', 'worker', 'escalation', 'reviewer', 'crossReviewer', 'triage'] as const;
export type Role = (typeof ROLES)[number];

export interface Config {
  /** Ordered `provider:model[@effort]` lists. For `worker` it is a pool that tasks rotate through; elsewhere a fallback chain. */
  roles: Record<Role, string[]>;
  maxParallel: number;
  /** Self-correction rounds a worker gets after its first attempt before the task escalates. */
  maxRetries: number;
  /** Rounds each escalation model gets. */
  escalationRetries: number;
  stallSeconds: number;
  attemptMinutes: number;
  cooldownSeconds: number;
  minFreeMb: number;
  image: string;
  memoryMb: number;
  cpus: number;
  /** null = detect from the repo. */
  setup: string | null;
  gates: Gate[] | null;
  /** Extra HTTPS hosts sandboxes may reach. Package registries are always available read-only. */
  egressAllow: string[];
}
export interface Gate { name: string; cmd: string; timeoutS?: number }

export const DEFAULTS: Config = {
  roles: {
    planner: ['claude:claude-opus-5-6', 'claude:claude-sonnet-5-6', 'gemini:gemini-4-carbon'],
    worker: ['opencode:opencode-go/deepseek-v4.1-flash', 'gemini:gemini-helium', 'opencode:opencode-go/glm-5.4', 'opencode:opencode-go/minimax-m4'],
    escalation: ['claude:claude-sonnet-5-6', 'claude:claude-opus-5-6'],
    reviewer: ['gemini:gemini-4-carbon', 'gemini:gemini-4-neon', 'claude:claude-sonnet-5-6'],
    crossReviewer: ['claude:claude-sonnet-5-6', 'opencode:opencode-go/glm-5.4'],
    triage: ['claude:claude-haiku-5-5', 'opencode:opencode-go/deepseek-v4.1-flash'],
  },
  maxParallel: 3, maxRetries: 2, escalationRetries: 1,
  stallSeconds: 240, attemptMinutes: 20, cooldownSeconds: 300, minFreeMb: 350,
  image: 'uao-worker', memoryMb: 1500, cpus: 3,
  setup: null, gates: null, egressAllow: [],
};

export type Overrides = Partial<Omit<Config, 'roles'>> & { roles?: Partial<Record<Role, string[]>> };

export const PROVIDERS = ['claude', 'opencode', 'gemini'] as const;
export type Provider = (typeof PROVIDERS)[number];
/** `provider` is a signed-in CLI from PROVIDERS, or the id of an API connection. */
export interface Candidate { id: string; provider: string; model: string; effort?: string; family: string }

export function parseCandidate(id: string): Candidate {
  const m = /^([a-z][a-z0-9-]*):([\w./:-]+?)(?:@(\w+))?$/.exec(id.trim());
  if (!m) throw new Error(`"${id}" is not provider:model`);
  const model = m[2]!;
  // The family decides review independence: OpenCode can serve Gemini or Claude models too.
  const name = model.split('/').pop()!;
  const family = /gemini/.test(name) ? 'gemini' : /claude/.test(name) ? 'claude' : /^[a-z]+/i.exec(name)?.[0].toLowerCase() ?? name;
  return { id: id.trim(), provider: m[1]!, model, effort: m[3], family };
}

const INT: [keyof Config, number, number][] = [['maxParallel', 1, 12], ['maxRetries', 0, 10], ['escalationRetries', 0, 10], ['stallSeconds', 30, 3600],
  ['attemptMinutes', 1, 240], ['cooldownSeconds', 0, 86400], ['minFreeMb', 0, 65536], ['memoryMb', 256, 65536], ['cpus', 1, 64]];

/** Validates untrusted JSON into overrides, dropping nothing silently: an unknown key or bad value throws. */
export function validateOverrides(raw: unknown): Overrides {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('config must be an object');
  const o = raw as Record<string, any>, out: Record<string, any> = {};
  for (const [k, v] of Object.entries(o)) {
    if (!(k in DEFAULTS)) throw new Error(`unknown setting "${k}"`);
    const int = INT.find(i => i[0] === k);
    if (int) { if (!Number.isInteger(v) || v < int[1] || v > int[2]) throw new Error(`${k} must be an integer from ${int[1]} to ${int[2]}`); out[k] = v; }
    else if (k === 'roles') {
      out.roles = {};
      for (const [r, list] of Object.entries(v ?? {})) {
        if (!ROLES.includes(r as Role)) throw new Error(`unknown role "${r}"`);
        if (!Array.isArray(list) || !list.length) throw new Error(`role ${r} needs at least one model`);
        out.roles[r] = [...new Set(list.map(x => parseCandidate(String(x)).id))];
      }
    }
    else if (k === 'image') { if (!/^[a-z0-9][\w./:-]*$/.test(v)) throw new Error('invalid image name'); out[k] = v; }
    else if (k === 'setup') { if (v !== null && typeof v !== 'string') throw new Error('setup must be a command or null'); out[k] = v; }
    else if (k === 'gates') {
      if (v !== null && !(Array.isArray(v) && v.every(g => typeof g?.name === 'string' && typeof g?.cmd === 'string' && g.cmd))) throw new Error('gates must be [{name, cmd}] or null');
      out[k] = v;
    }
    else if (k === 'egressAllow') {
      if (!Array.isArray(v) || !v.every(h => /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h))) throw new Error('egressAllow must be a list of hostnames');
      out[k] = v;
    }
  }
  return out as Overrides;
}

export function merge(...layers: (Overrides | null | undefined)[]): Config {
  const c = structuredClone(DEFAULTS);
  for (const l of layers) if (l) { const { roles, ...rest } = l; Object.assign(c, rest); Object.assign(c.roles, roles); }
  return c;
}
