const $ = s => document.querySelector(s);
/** Builds DOM only through text nodes: everything agents produce is untrusted. */
const h = (tag, props = {}, ...kids) => {
  const [name, ...cls] = tag.split('.'), e = document.createElement(name || 'div');
  if (cls.length) e.className = cls.join(' ');
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (k === 'class') e.className += ' ' + v; else if (k === 'value') e.value = v; else e.setAttribute(k, v === true ? '' : v);
  }
  e.append(...kids.flat(9).filter(x => x != null && x !== false).map(x => x instanceof Node ? x : document.createTextNode(String(x))));
  if (props?.value != null) e.value = props.value;
  return e;
};
const fill = (el, ...kids) => { el.replaceChildren(...h('div', {}, ...kids).childNodes); return el; };
const api = async (method, path, body) => {
  const r = await fetch('/api/' + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = await r.json(); if (!r.ok) throw new Error(j.error); return j;
};
let toastTimer; const toast = (m, bad) => { const t = $('#toast'); t.textContent = m; t.className = 'on' + (bad ? ' bad' : ''); t.hidePopover?.(); t.showPopover?.();   /* top layer, so an open dialog cannot cover it */ clearTimeout(toastTimer); toastTimer = setTimeout(() => t.className = '', bad ? 7000 : 3000); };
const act = async (btn, label, f) => { const old = btn.textContent; btn.disabled = true; btn.textContent = label; try { return await f(); } catch (e) { toast(e.message, true); } finally { btn.disabled = false; btn.textContent = old; } };

const S = { runs: [], sel: null, task: null, tab: 'stream', detail: null, view: 'runs', online: true, draft: {} };
const NAMES = { claude: 'Claude', opencode: 'OpenCode', gemini: 'Gemini' };
const ROLE = { planner: ['Planner', 'Splits the goal into subtasks'], worker: ['Workers', 'Subtasks rotate through this pool'], escalation: ['Escalation', 'Takes over when a worker is stuck'], reviewer: ['Reviewer', 'Audits every diff'], crossReviewer: ['Second reviewer', 'Used when the reviewer shares the author’s model family'], triage: ['Triage', 'Summaries and commit messages'] };
/** Model ids are provider:model, and the model part may itself contain colons and slashes. */
const provider = id => id.split(':')[0], model = id => id.slice(id.indexOf(':') + 1), short = id => model(id).split('/').pop();
const prov = id => NAMES[provider(id)] ? provider(id) : 'api';                                // colour class
const providers = () => ({ ...NAMES, ...Object.fromEntries((S.connections ?? []).map(c => [c.id, c.name])) });
const STATUS = {
  planning: ['Planning', 'live'], running: ['Running', 'live'], review: ['Needs you', 'attn'], done: ['Done', 'good'], failed: ['Failed', 'bad'], cancelled: ['Cancelled', ''],
  pending: ['Waiting', ''], preparing: ['Preparing sandbox', 'live'], working: ['Working', 'live'], gating: ['Running checks', 'live'], reviewing: ['In review', 'live'], ready: ['Ready to merge', 'attn'], merging: ['Verifying merge', 'live'], merged: ['Merged', 'good'], nuked: ['Destroyed', ''], blocked: ['Blocked', 'bad'],
};
const status = s => h('span.st', { class: STATUS[s]?.[1] }, STATUS[s]?.[0] ?? s);
const dur = ms => ms < 60e3 ? Math.round(ms / 1e3) + ' s' : ms < 36e5 ? Math.floor(ms / 6e4) + ' min ' + Math.round(ms % 6e4 / 1e3) + ' s' : (ms / 36e5).toFixed(1) + ' h';
const count = n => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(n);
const run = () => S.runs.find(r => r.id === S.sel), task = () => run()?.tasks.find(t => t.id === S.task);

// ── top bar ────────────────────────────────────────────────────────────────────────────────
function drawTop() {
  const by = {}; for (const u of S.usage ?? []) { const b = by[u.provider] ??= { calls: 0, tok: 0, ms: 0, cost: 0, errors: 0 }; b.calls += u.calls; b.tok += u.input + u.output; b.ms += u.ms; b.cost += u.cost; b.errors += u.errors; }
  fill($('#top'), h('h1', {}, 'Mission Control'), h('div.meters', { title: 'Last 24 hours' }, Object.entries(providers()).map(([p, name]) => {
    const b = by[p], cool = (S.cooldowns ?? []).find(c => c.key === p || c.key.startsWith(p + ':')), ready = !S.models || S.models[p]?.ready;
    return h('div.meter.num', { class: prov(p + ':'), title: (S.usage ?? []).filter(u => u.provider === p).map(u => `${u.model}: ${u.calls} calls, ${count(u.input)} in, ${count(u.output)} out, ${dur(u.ms)}${u.cost ? `, $${u.cost.toFixed(2)} at list price` : ''}`).join('\n') || 'Not used in the last 24 hours' },
      h('b', {}, name), !ready ? h('span.off', {}, 'not available') : b ? `${b.calls} calls · ${count(b.tok)} tokens · ${dur(b.ms)}` : 'idle', cool && h('span.off', { title: cool.why }, `paused ${dur(Math.max(0, cool.until - Date.now()))}`));
  })), !S.online && h('span.offline', {}, 'Reconnecting…'), S.docker === false && h('span.offline', {}, 'Docker is off'), h('button.link', { onclick: openKeys }, 'API keys'), h('button.link', { onclick: openSettings }, 'Models and limits'));
}

// ── goals ──────────────────────────────────────────────────────────────────────────────────
function drawRuns() {
  const d = S.draft, box = $('#runs');
  if (!box.firstChild) {
    const repo = h('input', { list: 'repos', placeholder: 'Path to a Git repository', value: S.lastRepo ?? '', required: true, autocomplete: 'off', spellcheck: 'false' });
    const branch = h('select'), goal = h('textarea', { placeholder: 'What should be built or fixed?', required: true });
    const models = h('details', {}, h('summary', {}, 'Models for this goal'), h('div'));
    const loadRepo = async () => {
      if (!repo.value) return;
      try {
        fill(branch, h('option', {}, 'Loading…'));
        const i = await api('GET', 'repo?path=' + encodeURIComponent(repo.value)); repo.setCustomValidity('');
        branch.replaceChildren(...i.branches.map(b => h('option', { value: b, selected: b === i.current }, b)));
        d.editor = chainEditor(i.effective.roles); models.lastChild.replaceChildren(d.editor.el);
      } catch (e) { branch.replaceChildren(); repo.setCustomValidity(e.message); }
    };
    repo.addEventListener('change', loadRepo); S.reloadRepo = loadRepo; if (repo.value) loadRepo();
    const send = h('button.btn.go', {}, 'Start');
    const phone = matchMedia('(max-width:820px)').matches;
    box.append(h('details.new', { open: !phone || !S.runs.length }, h('summary', {}, 'New goal'), h('form.goal', { onsubmit: e => { e.preventDefault(); act(send, 'Starting…', async () => {
      const roles = d.editor?.changed(); const r = await api('POST', 'runs', { repo: repo.value, branch: branch.value === 'Loading…' ? undefined : branch.value, goal: goal.value, overrides: roles ? { roles } : {} });
      goal.value = ''; models.open = false; if (phone) box.firstChild.open = false; await load(); select(r.id);
    }); } }, h('label', {}, 'Goal', goal), h('label', {}, 'Repository', repo), h('datalist', { id: 'repos' }, (S.repos ?? []).map(r => h('option', { value: r }))), h('label', {}, 'Merge into', branch), models, send)), h('div'));
  }
  box.lastChild.replaceChildren(...(S.runs.length ? S.runs.map(r => h('button.item', { 'aria-current': r.id === S.sel ? 'true' : null, onclick: () => select(r.id) }, h('p', {}, r.goal),
    h('div.meta', {}, status(r.status), h('span', {}, r.repo.split(/[\\/]/).pop()), r.tasks.length > 0 && h('span.num', {}, `${r.tasks.filter(t => t.status === 'merged').length} of ${r.tasks.length} merged`))))
    : [h('p.empty', {}, 'No goals yet. Describe one above; it is planned, built, checked and reviewed before it reaches you.')]));
}

// ── one goal ───────────────────────────────────────────────────────────────────────────────
function lane(t) {
  if (!t.attempts.length) return h('div.lane.empty');
  return h('div.lane', {}, t.attempts.map(a => h('div.seg', { class: `${prov(a.model)}${a.outcome && a.outcome !== 'passed' ? ' failed' : ''}${!a.ended ? ' now' : ''}`, style: `flex:${Math.max(1, ((a.ended ?? Date.now()) - a.started) / 1e3)}`, title: `${short(a.model)}: ${a.outcome ?? 'working'}${a.note ? '\n' + a.note : ''}` })));
}
function drawRun() {
  const r = run(), box = $('#run'); if (!r) return fill(box, h('p.empty', {}, 'Select a goal to see its subtasks.'));
  const ready = r.tasks.filter(t => t.status === 'ready').length, open = !['done', 'cancelled', 'failed'].includes(r.status);
  fill(box, h('div.pad', {}, h('button.link.back', { onclick: () => view('runs') }, '‹ Goals'), h('h2.goaltext', { title: r.goal, onclick: e => e.target.classList.toggle('all') }, r.goal),
    h('div.meta', {}, status(r.status), h('span', {}, `into ${r.branch}`), r.planner && h('span.who', { class: prov(r.planner) }, `planned by ${short(r.planner)}`)),
    r.error && h('p.st.bad', { style: 'margin-top:8px' }, r.error), r.summary && h('p.dim', { style: 'margin-top:10px' }, r.summary),
    h('div', { style: 'display:flex;gap:10px;margin-top:12px;flex-wrap:wrap' },
      ready > 1 && h('button.btn.go', { onclick: e => act(e.target, 'Merging…', async () => { const o = await api('POST', `runs/${r.id}/merge-all`); const bad = Object.values(o).filter(x => x.error); toast(bad.length ? bad[0].error : 'Merged', bad.length); }) }, `Merge all ${ready}`),
      open && h('button.btn.stop', { onclick: e => confirm('Stop this goal and destroy every sandbox that is not merged?') && act(e.target, 'Stopping…', () => api('POST', `runs/${r.id}/cancel`)) }, 'Stop goal'))),
    r.status === 'planning' ? h('div.pad.dim', { id: 'planlog', style: 'padding-top:0' }) : null,
    ...r.tasks.map(t => h('button.item', { 'aria-current': t.id === S.task ? 'true' : null, onclick: () => openTask(t.id) }, h('strong', { style: 'font-weight:600' }, t.title), lane(t),
      h('div.meta', {}, status(t.status), t.attempts.length > 0 && h('span.who', { class: prov(t.attempts.at(-1).model) }, short(t.attempts.at(-1).model)), t.attempts.length > 1 && h('span.num', {}, `attempt ${t.attempts.length}`), t.stat && h('span.num', {}, `+${t.stat.add} −${t.stat.del}`), t.deps.length > 0 && h('span', {}, `after ${t.deps.join(', ')}`)),
      t.error && h('p.st.bad', { style: 'margin-top:4px' }, t.error.split('\n')[0]))));
  drawPlanLog();
}
function drawPlanLog() { const p = $('#planlog'); if (p) p.replaceChildren(...(S.planEvents ?? []).filter(e => e.run === S.sel).slice(-14).reduce((o, e) => joinText([...o, e]), []).map(row).filter(Boolean)); }

// ── one subtask ────────────────────────────────────────────────────────────────────────────
const clock = ts => h('time', {}, new Date(ts).toLocaleTimeString([], { hour12: false }));
function row(e) {
  const d = e.data, mk = (cls, ...k) => h('div.ev', { class: cls }, clock(e.ts), h('div', {}, ...k));
  switch (e.kind) {
    case 'text': return mk('', h('div.txt', {}, d.text.trimEnd()));
    case 'tool': return mk('', h('details', {}, h('summary', {}, h('i', {}, d.tool + ' '), d.arg.length > 180 ? d.arg.slice(0, 180) + '…' : d.arg, d.code ? h('span.st.bad', {}, `  exit ${d.code}`) : ''), h('pre', {}, d.arg.length > 180 ? d.arg + '\n\n' : '', d.out || '(no output)')));
    case 'gate': return mk(d.ok ? 'good' : 'bad', h('details', {}, h('summary', { style: 'color:inherit' }, `${d.name} ${d.ok ? 'passed' : 'failed'} in ${dur(d.ms)}`), h('pre', {}, d.out)));
    case 'provider': return d.state === 'start' ? h('div.ev.turn', { class: prov(d.model) }, clock(e.ts), h('div', {}, `${short(d.model)} · ${ROLE[d.role]?.[0] ?? d.role}`)) : d.state === 'error' ? mk('bad', `${short(d.model)} stopped: ${d.error}`) : null;
    case 'review': return mk(d.verdict === 'approve' ? 'good' : 'bad', `${short(d.by)} ${d.verdict === 'approve' ? 'approved' : 'requested changes'}: ${d.summary}`);
    case 'egress': return d.ok ? null : mk('note', `Blocked network request to ${d.target} (${d.why})`);
    case 'failover': return mk('note', `${short(d.from)} became unavailable (${d.why}). Work kept:`, h('pre', {}, d.kept || 'nothing written yet'));
    case 'escalate': return mk('note', `Retries used up. Escalating from ${short(d.from)} to ${short(d.to)}`);
    case 'status': case 'drill': return mk(e.kind === 'drill' ? 'note' : '', d.text);
  }
}
/** Models stream in fragments; show consecutive ones from the same model as one passage. */
const joinText = evs => evs.reduce((out, e) => { const p = out.at(-1); if (e.kind === 'text' && p?.kind === 'text' && p.data.model === e.data.model) out[out.length - 1] = { ...p, data: { ...p.data, text: p.data.text + e.data.text } }; else out.push(e); return out; }, []);
function drawDiff(t, patch) {
  const notes = t.reviews.flatMap(r => r.issues.map(i => ({ ...i, by: r.by }))), out = [];
  for (const part of patch.split(/^(?=diff --git )/m).filter(Boolean)) {
    const name = /^diff --git a\/.+? b\/(.+)$/m.exec(part)?.[1] ?? 'file', rows = []; let a = 0, b = 0, add = 0, del = 0, body = false;
    for (const l of part.split('\n')) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)/.exec(l);
      if (m) { a = +m[1]; b = +m[2]; body = true; rows.push(h('tr.h', {}, h('td.n'), h('td.n'), h('td', {}, m[3] || '⋯'))); continue; }
      if (!body || l === '' || l[0] === '\\') continue;
      const k = l[0] === '+' ? 'a' : l[0] === '-' ? 'd' : ''; if (k === 'a') add++; if (k === 'd') del++;
      rows.push(h('tr', { class: k }, h('td.n', {}, k === 'a' ? '' : a), h('td.n', {}, k === 'd' ? '' : b), h('td', {}, l.slice(1) || ' ')));
      if (k !== 'd') for (const n of notes) if (!n.shown && n.file && name.endsWith(n.file.replace(/^\/?work\//, '')) && n.line === b) { n.shown = true; rows.push(h('tr.c', {}, h('td', { colspan: 3 }, h('strong', {}, `${short(n.by)}, ${n.severity}: `), n.detail))); }
      if (k !== 'a') a++; if (k !== 'd') b++;
    }
    out.push(h('details.file', { open: rows.length < 600 }, h('summary', {}, name + '  ', h('span.add', {}, '+' + add), ' ', h('span.del', {}, '−' + del)), h('div.code', {}, body ? h('table', {}, h('tbody', {}, rows)) : h('p.pad.dim', {}, 'No text changes to show (binary, rename or mode change).'))));
  }
  return [t.flags.length > 0 && h('p.flags', {}, 'Check before merging: ' + t.flags.join('; ')), ...t.reviews.map(r => h('div.audit', { class: prov(r.by) }, h('h3', {}, h('span.who', {}, short(r.by)), r.verdict === 'approve' ? ' approved' : ' requested changes'), h('p', {}, r.summary),
    r.issues.length > 0 && h('ul', {}, r.issues.map(i => h('li', {}, h('span', { class: 'st ' + (i.severity === 'minor' ? '' : 'bad') }, i.severity), i.file ? h('span.mono.dim', {}, ` ${i.file}${i.line ? ':' + i.line : ''}`) : '', ' ' + i.detail))))),
    ...(out.length ? out : [h('p.dim', {}, t.status === 'nuked' ? 'This sandbox and its diff were destroyed.' : 'The diff appears once the checks pass.')])];
}
function drawTask() {
  const t = task(), box = $('#task'); if (!t) return fill(box, h('p.empty', {}, 'Select a subtask to watch it work and review its diff.'));
  const old = box.querySelector('.body'), same = box.dataset.key === t.id + S.tab, stick = !old || old.scrollHeight - old.scrollTop - old.clientHeight < 60, pos = old?.scrollTop ?? 0, note = box.querySelector('.actions input')?.value ?? '';
  const d = S.detail?.task.id === t.id ? S.detail : null, tabs = { stream: 'Stream', diff: 'Diff and audit', checks: 'Checks', spec: 'Spec' };
  const busy = ['preparing', 'working', 'gating', 'reviewing'].includes(t.status), gone = ['merged', 'nuked'].includes(t.status);
  const body = h('div.body', {}, !d ? h('p.dim', {}, 'Loading…') : S.tab === 'stream' ? joinText(d.events).map(row) : S.tab === 'diff' ? drawDiff(t, d.patch)
    : S.tab === 'checks' ? (t.gates.length ? t.gates.map(g => h('details.gate', { open: !g.ok }, h('summary', {}, h('span', { class: 'st ' + (g.ok ? 'good' : 'bad') }, g.ok ? 'Passed ' : 'Failed '), h('span.mono', {}, `${g.name}: ${g.cmd}`), h('span.dim.num', {}, `  ${dur(g.ms)}`)), h('pre', {}, g.out))) : h('p.dim', {}, 'No checks have run yet.'))
    : [h('p.spec', {}, t.spec), t.acceptance.length > 0 && h('ul', { style: 'margin:14px 0;padding-left:18px' }, t.acceptance.map(a => h('li', {}, a))), t.message && h('div', {}, h('h3', { style: 'margin-top:16px' }, 'Commit message'), h('p.spec.mono', {}, t.message))]);
  const input = h('input.grow', { placeholder: 'What should change?', 'aria-label': 'Feedback for the worker', value: note });
  fill(box, h('div.head', {}, h('button.link.back', { onclick: () => view('run') }, '‹ Subtasks'), h('h2', {}, t.title), h('div.meta', {}, status(t.status), t.started && h('span.num', {}, dur((t.ended ?? Date.now()) - t.started)), t.blockedEgress > 0 && h('span.st.attn.num', {}, `${t.blockedEgress} network requests blocked`), t.mergedAs && h('span.mono', {}, t.mergedAs.slice(0, 10))),
    h('div.tabs', { role: 'tablist' }, Object.entries(tabs).map(([k, v]) => h('button', { role: 'tab', 'aria-selected': String(k === S.tab), onclick: () => { S.tab = k; drawTask(); } }, v)))), body,
    !gone && h('div.actions', {},
      !busy && t.status !== 'pending' && t.status !== 'merging' && input,
      !busy && t.status !== 'pending' && t.status !== 'merging' && h('button.btn', { onclick: e => act(e.target, 'Sending…', async () => { await api('POST', `tasks/${t.id}/retry`, { note: input.value }); input.value = ''; S.tab = 'stream'; }) }, t.status === 'ready' ? 'Request changes' : 'Try again'),
      h('button.btn.stop', { disabled: t.status === 'merging', onclick: e => act(e.target, 'Destroying…', async () => { await api('POST', `tasks/${t.id}/nuke`); toast('Sandbox destroyed'); }) }, 'Destroy'),
      t.status === 'ready' && h('button.btn.go', { onclick: e => act(e.target, 'Verifying…', async () => { const r = await api('POST', `tasks/${t.id}/merge`); toast(r.merged ? `Merged into ${run().branch}` : 'The branch moved, so this went back for repair'); }) }, `Merge into ${run().branch}`)));
  box.dataset.key = t.id + S.tab;
  body.scrollTop = !same ? (S.tab === 'stream' ? body.scrollHeight : 0) : S.tab === 'stream' && stick ? body.scrollHeight : pos;
}

// ── settings ───────────────────────────────────────────────────────────────────────────────
function chainEditor(roles) {
  const start = structuredClone(roles), cur = structuredClone(roles), el = h('div', { style: 'display:grid;gap:14px;padding-top:8px' });
  const options = sel => { const all = new Set([sel, ...Object.values(S.models ?? {}).flatMap(m => m.models)]); return Object.entries(providers()).map(([p, name]) => { const own = [...all].filter(x => provider(x) === p); return own.length > 0 && h('optgroup', { label: name }, own.map(x => h('option', { value: x, selected: x === sel }, model(x).replace('opencode-go/', '') + (NAMES[p] ? '' : ` (${name})`)))); }); };
  const draw = () => fill(el, ...Object.keys(ROLE).map(r => h('div.role', {}, h('div', {}, h('h3', {}, ROLE[r][0]), h('p', {}, ROLE[r][1])), h('div.chain', {}, cur[r].map((c, i) => h('div', {},
    h('select', { class: prov(c), 'aria-label': `${ROLE[r][0]} model ${i + 1}`, onchange: e => { cur[r][i] = e.target.value; draw(); } }, options(c)),
    cur[r].length > 1 && h('button.btn.x', { type: 'button', 'aria-label': 'Remove', onclick: () => { cur[r].splice(i, 1); draw(); } }, '×'))),
    h('button.link', { type: 'button', style: 'justify-self:start', onclick: () => { cur[r].push(cur[r].at(-1)); draw(); } }, r === 'worker' ? 'Add to pool' : 'Add fallback')))));
  draw();
  return { el, changed: () => { const o = Object.fromEntries(Object.entries(cur).filter(([k, v]) => JSON.stringify(v) !== JSON.stringify(start[k]))); return Object.keys(o).length ? o : null; }, value: () => cur };
}
const LIMITS = { maxParallel: 'Parallel subtasks', maxRetries: 'Retries before escalating', escalationRetries: 'Retries per escalation', attemptMinutes: 'Minutes per attempt', stallSeconds: 'Seconds before a stall', cooldownSeconds: 'Provider pause (s)', memoryMb: 'Sandbox memory (MB)', cpus: 'Sandbox CPUs' };
async function openSettings() {
  const d = $('#settings'); let scope = '', eff = S.config, saved = S.overrides;
  const draw = () => {
    const ed = chainEditor(eff.roles), nums = Object.fromEntries(Object.keys(LIMITS).map(k => [k, h('input', { type: 'number', min: 0, value: eff[k] })]));
    const hosts = h('input', { value: eff.egressAllow.join(', '), placeholder: 'None. Package registries always work.' }), gates = h('textarea', { placeholder: 'Detected from the repository. To override, one per line: name: command', style: 'min-height:70px' }), image = h('input', { value: eff.image });
    if (eff.gates) gates.value = eff.gates.map(g => `${g.name}: ${g.cmd}`).join('\n');
    const save = h('button.btn.go', {}, 'Save');
    fill(d, h('form', { onsubmit: e => { e.preventDefault(); act(save, 'Saving…', async () => {
      const next = structuredClone(saved), roles = ed.changed(); if (roles) next.roles = { ...next.roles, ...roles };
      for (const [k, i] of Object.entries(nums)) if (+i.value !== eff[k]) next[k] = +i.value;
      const eg = hosts.value.split(/[\s,]+/).filter(Boolean); if (eg.join() !== eff.egressAllow.join()) next.egressAllow = eg;
      const gs = gates.value.split('\n').filter(l => l.trim()).map(l => { const i = l.indexOf(':'); if (i < 1) throw new Error('Write each check as name: command'); return { name: l.slice(0, i).trim(), cmd: l.slice(i + 1).trim() }; });
      if (JSON.stringify(gs) !== JSON.stringify((eff.gates ?? []).map(({ name, cmd }) => ({ name, cmd })))) next.gates = gs.length ? gs : null;
      if (image.value !== eff.image) next.image = image.value;
      await (scope ? api('PUT', 'project', { repo: scope, config: next }) : api('PUT', 'config', next)); await load(); S.reloadRepo?.(); d.close(); toast('Saved. The next goal uses these settings.');
    }); } }, h('h2', {}, 'Models and limits'),
      h('label', {}, 'Applies to', h('select', { onchange: async e => { scope = e.target.value; if (scope) { const i = await api('GET', 'repo?path=' + encodeURIComponent(scope)); eff = i.effective; saved = i.config; } else { eff = S.config; saved = S.overrides; } draw(); } }, h('option', { value: '' }, 'All repositories'), (S.repos ?? []).map(r => h('option', { value: r, selected: r === scope }, r)))),
      ed.el, h('div.nums', {}, Object.entries(LIMITS).map(([k, v]) => h('label', {}, v, nums[k]))), h('label', {}, 'Extra hosts sandboxes may reach', hosts), h('label', {}, 'Checks', gates), h('label', {}, 'Sandbox image', image),
      h('div', {}, h('h3', { style: 'font-size:14px' }, 'Open on your phone'), S.phone ? h('p.dim', {}, 'With Tailscale on, open this private link once: ', h('a.mono', { href: S.phone, style: 'color:var(--gemini);overflow-wrap:anywhere' }, S.phone)) : h('p.dim', {}, 'Start Tailscale on this PC and restart Mission Control to get a private link.')),
      h('div.row', {}, h('button.btn', { type: 'button', onclick: () => d.close() }, 'Close'), save)));
  };
  draw(); d.showModal();
}

// ── API keys ───────────────────────────────────────────────────────────────────────────────
const KINDS = {
  claude: { label: 'Claude', name: 'Claude API', type: 'claude', hint: 'From console.anthropic.com' },
  gemini: { label: 'Gemini', name: 'Gemini API', type: 'gemini', hint: 'From aistudio.google.com' },
  openai: { label: 'OpenAI', name: 'OpenAI', type: 'openai', url: 'https://api.openai.com/v1', hint: 'From platform.openai.com' },
  openrouter: { label: 'OpenRouter', name: 'OpenRouter', type: 'openai', url: 'https://openrouter.ai/api/v1', hint: 'From openrouter.ai' },
  custom: { label: 'Custom address (OpenAI format)', name: '', type: 'openai', custom: true, hint: 'Leave empty if the server needs none' },
  customClaude: { label: 'Custom address (Claude format)', name: '', type: 'anthropic', custom: true, hint: 'Leave empty if the server needs none' },
};
function openKeys() {
  const d = $('#settings');
  const field = (label, input, note) => h('label', {}, label, input, note && h('span', {}, note));
  const form = (kind, c) => {
    const k = KINDS[kind], custom = k.custom || c, name = h('input', { value: c?.name ?? k.name, maxlength: 40, required: true, placeholder: 'My server' });
    const url = h('input', { value: c?.baseUrl ?? k.url ?? '', required: true, placeholder: 'https://example.com/v1 or http://localhost:11434', spellcheck: 'false', autocapitalize: 'off' });
    const key = h('input', { type: 'password', autocomplete: 'new-password', required: !k.custom && !c, placeholder: c?.hasKey ? 'Saved. Enter a new key to replace it' : '' });
    const models = h('input', { value: c && !c.listed ? c.models.join(', ') : '', placeholder: 'All models the provider lists', spellcheck: 'false', autocapitalize: 'off' });
    const save = h('button.btn.go', {}, c ? 'Save' : 'Add');
    return h('form.key', { onsubmit: e => { e.preventDefault(); act(save, 'Checking…', async () => {
      const r = await api('POST', 'connections', { id: c?.id, type: k.type, name: name.value, baseUrl: k.custom || k.url || c ? url.value : undefined, key: key.value, models: models.value });
      key.value = ''; await load(); S.reloadRepo?.(); draw(); toast(`${r.name} works, with ${r.models.length} model${r.models.length === 1 ? '' : 's'}. Choose them under Models and limits.`);
    }); } }, field('Name', name), (k.custom || (c && c.type !== 'claude' && c.type !== 'gemini')) && field('Address', url), field('API key', key, !c && k.hint), field('Only these models', models),
      h('div.row', {}, h('button.btn', { type: 'button', onclick: () => draw() }, 'Cancel'), save));
  };
  const draw = (kind, edit) => {
    const list = S.connections ?? [];
    fill(d, h('div.pane', {}, h('h2', {}, 'API keys'), h('p.dim', {}, 'Your signed-in Claude, OpenCode and Gemini apps work without a key. Add one to use another account or provider. Use is billed by that provider.'),
      list.map(c => h('div.conn', {}, h('div', {}, h('strong', {}, c.name), h('p.dim', {}, `${new URL(c.baseUrl).host} · ${c.models.length} model${c.models.length === 1 ? '' : 's'} · ${c.hasKey ? 'key saved' : 'no key'}`)),
        h('button.btn', { onclick: () => draw(null, c) }, 'Edit'), h('button.btn.stop', { onclick: e => act(e.target, 'Removing…', async () => { await api('DELETE', 'connections/' + c.id); await load(); S.reloadRepo?.(); draw(); }) }, 'Remove'))),
      edit ? form(Object.keys(KINDS).find(k => KINDS[k].type === edit.type), edit) : kind ? form(kind) : null,
      !edit && field('Add a provider', h('select', { onchange: e => draw(e.target.value) }, h('option', { value: '', selected: !kind }, 'Choose…'), Object.entries(KINDS).map(([v, k]) => h('option', { value: v, selected: v === kind }, k.label)))),
      h('p.dim', {}, 'Keys are kept in this computer’s credential store. They are never shown again and never enter a sandbox.'),
      !kind && !edit && h('div.row', {}, h('button.btn', { onclick: () => d.close() }, 'Close'))));
  };
  draw(); d.showModal();
}

// ── state ──────────────────────────────────────────────────────────────────────────────────
const view = v => { S.view = v; $('#app').dataset.view = v; };
async function select(id) {
  S.sel = id; S.task = null; S.detail = null; view('run'); drawRuns(); drawRun(); drawTask(); location.hash = id;
  if (run()?.status === 'planning') { S.planEvents = await api('GET', `runs/${id}/events`); drawPlanLog(); }
  else if (matchMedia('(min-width:821px)').matches) { const t = run()?.tasks.find(t => t.status === 'ready') ?? run()?.tasks[0]; if (t) openTask(t.id); }
}
async function openTask(id) { S.task = id; S.detail = null; const t = task(); S.tab = ['ready', 'merged'].includes(t?.status) ? 'diff' : 'stream'; view('task'); drawRun(); drawTask(); location.hash = `${S.sel}/${id}`; await loadTask(); }
async function loadTask() { const id = S.task; if (!id) return; const d = await api('GET', `tasks/${id}`); if (S.task === id) { S.detail = d; drawTask(); } }
const dirty = new Set(); let timer = 0;   // not requestAnimationFrame: it never fires in a covered or background window
const redraw = (...w) => { w.forEach(x => dirty.add(x)); timer ||= setTimeout(() => { timer = 0; const d = [...dirty]; dirty.clear(); for (const f of d) f(); }, 16); };
async function load() { Object.assign(S, await api('GET', 'state')); redraw(drawTop, drawRuns, drawRun, drawTask); }
function connect() {
  const es = new EventSource('/api/stream');
  es.onopen = () => { const was = S.online; S.online = true; if (!was) { load(); loadTask(); } drawTop(); };
  es.onerror = () => { S.online = false; drawTop(); };
  es.onmessage = m => {
    const e = JSON.parse(m.data);
    if (e.type === 'run') { const r = S.runs.find(x => x.id === e.run.id); if (r) Object.assign(r, e.run); else S.runs.unshift({ ...e.run, tasks: [] }); redraw(drawRuns, drawRun); }
    if (e.type === 'task') {
      const r = S.runs.find(x => x.id === e.task.run); if (!r) return; const i = r.tasks.findIndex(t => t.id === e.task.id), before = r.tasks[i]?.status;
      if (i < 0) r.tasks.push(e.task); else r.tasks[i] = e.task; redraw(drawRuns, drawRun);
      if (r.id === S.sel && !S.task && matchMedia('(min-width:821px)').matches) openTask(r.tasks[0].id);   // planning just finished: show the work
      if (e.task.id === S.task) { if (before !== e.task.status) loadTask(); redraw(drawTask); }
    }
    if (e.type === 'models') { const first = !S.models || e.connections.length !== S.connections?.length; S.models = e.models; S.connections = e.connections; redraw(drawTop); if (first) S.reloadRepo?.(); }
    if (e.type === 'usage') { S.usage = e.usage; redraw(drawTop); }
    if (e.type === 'event') { const v = e.event; if (v.task && v.task === S.task && S.detail) { S.detail.events.push(v); if (S.tab === 'stream') appendEvent(v); } if (!v.task && v.run === S.sel) { (S.planEvents ??= []).push(v); redraw(drawPlanLog); } }
  };
}
/** Streams append instead of redrawing, so open details and selections survive. */
function appendEvent(v) { const b = $('#task .body'); if (!b) return; const stick = b.scrollHeight - b.scrollTop - b.clientHeight < 80, evs = S.detail.events, p = evs.at(-2), last = b.lastElementChild?.querySelector('.txt');
  if (v.kind === 'text' && last && p?.kind === 'text' && p.data.model === v.data.model) last.append(v.data.text); else { const r = row(v); if (r) b.append(r); } if (stick) b.scrollTop = b.scrollHeight; }
const boot = async () => {
  await load(); connect(); const [r, t] = location.hash.slice(1).split('/');
  if (r && S.runs.some(x => x.id === r)) { await select(r); if (t && run().tasks.some(x => x.id === t)) openTask(t); } else { drawRun(); drawTask(); }
  setInterval(async () => { const s = await api('GET', 'state').catch(() => null); if (s) { Object.assign(S, { cooldowns: s.cooldowns, models: s.models, connections: s.connections, docker: s.docker, repos: s.repos }); drawTop(); } }, 20000);
};
boot().catch(e => toast(e.message, true));
