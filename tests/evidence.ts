// Prints the decisive events of a run from the orchestrator's own log. Usage: bun tests/evidence.ts <run>
import { api, brief } from './api.ts';
const id = process.argv[2]!, s = await api('GET', '/api/state'), r = s.runs.find((x: any) => x.id === id);
const t0 = r.created, at = (ts: number) => `+${String(Math.round((ts - t0) / 1000)).padStart(4)}s`, one = (x: string, n = 200) => String(x ?? '').replace(/\s+/g, ' ').slice(0, n);
const show = (e: any): string | null => {
  const d = e.data;
  switch (e.kind) {
    case 'provider': return d.state === 'start' ? `START     ${d.role} ${d.model}` : `${d.state.toUpperCase().padEnd(9)} ${d.role} ${d.model} (${Math.round(d.ms / 1000)}s)${d.error ? ' ' + one(d.error) : ''}`;
    case 'gate': return `GATE      ${d.name}: ${d.ok ? 'pass' : 'FAIL  ' + one(d.out.match(/.*Error.*/)?.[0] ?? d.out, 160)}`;
    case 'review': return `REVIEW    ${d.by}: ${d.verdict}. ${one(d.summary, 160)}`;
    case 'failover': return `FAILOVER  from ${d.from} (${d.why}); kept in sandbox: ${one(d.kept)}`;
    case 'escalate': return `ESCALATE  ${d.from} -> ${d.to}`;
    case 'drill': return `DRILL     ${one(d.text)}`;
    case 'status': return `STATUS    ${one(d.text)}`;
    case 'egress': return d.ok ? null : `BLOCKED   ${d.target}`;
    default: return null;
  }
};
console.log(`GOAL ${one(r.goal, 400)}\nREPO branch ${r.branch}, base ${r.base.slice(0, 10)}\n\n${await brief(id)}`);
for (const [name, evs] of [['planning', await api('GET', `/api/runs/${id}/events`)], ...await Promise.all(r.tasks.map(async (t: any) => [t.key, (await api('GET', `/api/tasks/${t.id}`)).events]))] as [string, any[]][])
  console.log(`\n-- ${name}\n` + evs.map(e => { const l = show(e); return l && `${at(e.ts)}  ${l}`; }).filter(Boolean).join('\n'));
