import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.UAO_INSTANCE = 'test';
process.env.UAO_HOME = mkdtempSync(join(tmpdir(), 'uao-t-'));
const { validatePlan } = await import('../src/engine.ts');
const { classify } = await import('../src/brains.ts');
const { merge, parseCandidate, validateOverrides } = await import('../src/config.ts');
const { patchStat, riskFlags } = await import('../src/detect.ts');
const { Conflict, Mirror } = await import('../src/git.ts');
const { must } = await import('../src/proc.ts');
const { makeTestbed } = await import('./make-testbed.ts');

const T = (id: string, files: string[], depends_on: string[] = []) => ({ id, title: id, spec: 'x'.repeat(30), files, depends_on, acceptance: [], complexity: 'low' });
describe('plan validation', () => {
  test('accepts a DAG', () => expect(validatePlan({ tasks: [T('a', ['1']), T('b', ['2']), T('c', ['1', '2'], ['a', 'b'])] })).toBeUndefined());
  test('rejects cycles', () => expect(validatePlan({ tasks: [T('a', [], ['b']), T('b', [], ['a'])] })).toContain('cycle'));
  test('rejects unknown dependencies', () => expect(validatePlan({ tasks: [T('a', [], ['z'])] })).toContain('unknown'));
  test('rejects parallel edits of one file', () => expect(validatePlan({ tasks: [T('a', ['x']), T('b', ['x'])] })).toContain('both change x'));
  test('allows shared files along a transitive dependency', () => expect(validatePlan({ tasks: [T('a', ['x']), T('b', ['y'], ['a']), T('c', ['x'], ['b'])] })).toBeUndefined());
  test('rejects ids that are not safe container names', () => expect(validatePlan({ tasks: [T('a; rm', [])] })).toContain('slug'));
});

describe('config', () => {
  test('family is about the model, not the provider', () => expect([parseCandidate('opencode:opencode-go/gemini-4-argon').family, parseCandidate('gemini:gemini-helium').family]).toEqual(['gemini', 'gemini']));
  test('layers override per role', () => { const c = merge({ roles: { reviewer: ['claude:a'] } }, { roles: { worker: ['claude:b'] } }); expect([c.roles.reviewer, c.roles.worker]).toEqual([['claude:a'], ['claude:b']]); });
  test('merging never mutates the defaults', () => expect(merge().roles.reviewer[0]).toBe('gemini:gemini-4-carbon'));
  test.each([[{ nope: 1 }], [{ maxParallel: 0 }], [{ roles: { worker: [] } }], [{ roles: { worker: ['no-model'] } }], [{ image: '--privileged' }], [{ egressAllow: ['http://x'] }]])('rejects %j', v => expect(() => validateOverrides(v)).toThrow());
});

test('error classification', () => {
  expect(['HTTP 429', 'RESOURCE_EXHAUSTED: quota', 'You have hit your usage limit', 'overloaded_error 529', '401 Unauthorized', 'Unknown model: foo', 'segfault'].map(classify))
    .toEqual(['rate_limit', 'rate_limit', 'rate_limit', 'rate_limit', 'auth', 'model', 'crash']);
});

test('risk flags', () => {
  const p = 'diff --git a/.husky/pre-commit b/.husky/pre-commit\nnew file mode 120000\n--- /dev/null\n+++ b/x\n@@ -0,0 +1,2 @@\n+a\n+--- b\n-c\n';
  expect(riskFlags('diff --git a/test/a.test.js b/test/a.test.js\nnew file mode 100644\n')).toEqual([]);
  expect(riskFlags('diff --git a/test/a.test.js b/test/a.test.js\nindex 1..2 100644\n')).toEqual(['changes existing tests']);
  expect(riskFlags(p)).toEqual(['changes Git hooks or tool config', 'adds a symlink']);
  expect(patchStat(p)).toEqual({ files: 1, add: 2, del: 1 });
});

describe('merging', () => {
  let repo = '', m: InstanceType<typeof Mirror>;
  const g = (...a: string[]) => must(['git', '-C', repo, ...a]);
  /** Commits a change on a throwaway branch and returns its patch, leaving main alone. */
  const patchOf = async (f: string, s: string) => {
    await g('checkout', '-q', '-B', 'tmp', 'main'); writeFileSync(join(repo, f), s); await g('add', '-A'); await g('commit', '-q', '-m', 'x');
    const p = await g('diff', '--binary', '--full-index', 'main', 'tmp'); await g('checkout', '-q', 'main'); await g('branch', '-q', '-D', 'tmp'); return p;
  };
  beforeAll(async () => { repo = await makeTestbed(join(process.env.UAO_HOME!, 'repo')); m = new Mirror(repo); });
  afterAll(() => { try { rmSync(process.env.UAO_HOME!, { recursive: true, force: true }); } catch { /* sqlite still open on Windows */ } });

  test('publishes to a checked-out branch and runs no repository hook', async () => {
    writeFileSync(join(repo, '.git', 'hooks', 'post-merge'), `#!/bin/sh\necho ran > "${repo.replaceAll('\\', '/')}/HOOK_RAN"\n`, { mode: 0o755 });
    const p = await patchOf('src/a.js', '/** a */\nexport const a = 1;\n');
    await m.sync(); const tip = await m.tip('main'), c = await m.commitPatch(tip, p, 'Add a');
    await m.publish('main', tip, c);
    expect((await g('rev-parse', 'main')).trim()).toBe(c);
    expect(readFileSync(join(repo, 'src/a.js'), 'utf8')).toContain('a = 1');
    expect((await g('status', '--porcelain')).trim()).toBe('');
    expect((await g('for-each-ref', '--format=%(refname)')).trim()).toBe('refs/heads/main');
  });
  test('reports conflicts and leaves the repository untouched', async () => {
    const p = await patchOf('README.md', 'mine\n'); writeFileSync(join(repo, 'README.md'), 'theirs\n'); await g('commit', '-qam', 'theirs');
    await m.sync(); const tip = await m.tip('main');
    expect(m.commitPatch(tip, p, 'x')).rejects.toBeInstanceOf(Conflict);
    expect((await g('rev-parse', 'main')).trim()).toBe(tip);
  });
  test('refuses to overwrite uncommitted edits', async () => {
    const p = await patchOf('README.md', 'agent\n'); await m.sync(); const tip = await m.tip('main'), c = await m.commitPatch(tip, p, 'x');
    writeFileSync(join(repo, 'README.md'), 'unsaved work\n');
    expect(m.publish('main', tip, c)).rejects.toThrow();
    await Bun.sleep(300); expect(readFileSync(join(repo, 'README.md'), 'utf8')).toBe('unsaved work\n');
    await g('checkout', '-q', 'README.md');
  });
  test('refuses when the branch moved after verification', async () => {
    const p = await patchOf('b.txt', 'b\n'); await m.sync(); const tip = await m.tip('main'), c = await m.commitPatch(tip, p, 'x');
    await g('commit', '-q', '--allow-empty', '-m', 'moved');
    expect(m.publish('main', tip, c)).rejects.toThrow('moved');
  });
});
