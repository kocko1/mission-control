import type { Gate } from './config.ts';
import type { Sandbox } from './sandbox.ts';

/** Reads build metadata inside the sandbox and derives install + verification commands. */
export async function detect(sb: Sandbox): Promise<{ setup: string | null; gates: Gate[]; notes: string[] }> {
  const files = new Set((await sb.sh('git ls-files | head -5000')).out.split('\n').filter(Boolean));
  const read = async (f: string) => files.has(f) ? (await sb.sh(`cat ${f}`)).out : '';
  const setup: string[] = [], gates: Gate[] = [], notes: string[] = [];

  if (files.has('package.json')) {
    let pkg: any = {}; try { pkg = JSON.parse(await read('package.json')); } catch { notes.push('package.json is not valid JSON'); }
    const pm = files.has('pnpm-lock.yaml') ? 'pnpm' : files.has('bun.lock') || files.has('bun.lockb') ? 'bun' : 'npm';
    // Installs even with no dependencies yet, since a worker may add the first one, but never adds a lockfile the repo does not keep.
    const locked = pm !== 'npm' || files.has('package-lock.json') || files.has('npm-shrinkwrap.json');
    setup.push(`${pm} install${locked ? '' : ' --no-package-lock'}`);
    for (const s of ['build', 'typecheck', 'lint', 'test']) {
      const cmd = pkg.scripts?.[s];
      if (cmd && !/no test specified/.test(cmd)) gates.push({ name: s, cmd: `${pm} run ${s}` });
    }
  }
  const py = await read('pyproject.toml');
  if (files.has('requirements.txt')) setup.push('pip install --user -q -r requirements.txt');
  if (py && /\[build-system\]/.test(py)) setup.push('pip install --user -q -e .');
  const all = [...files];
  if (all.some(f => f.endsWith('.py'))) {
    gates.push({ name: 'py-compile', cmd: 'git ls-files -z "*.py" | xargs -0 -r python3 -m py_compile' });
    if (/\[tool\.ruff/.test(py) || files.has('ruff.toml')) gates.push({ name: 'ruff', cmd: 'ruff check .' });
    if (all.some(f => /(^|\/)(test_[^/]*|[^/]*_test)\.py$/.test(f))) gates.push({ name: 'pytest', cmd: 'python3 -m pytest -q' });
  }
  if (files.has('Cargo.toml')) {
    if ((await sb.sh('command -v cargo')).code) notes.push('Cargo project: set the sandbox image to uao-worker-rust so gates can run');
    gates.push({ name: 'cargo-build', cmd: 'cargo build --all-targets', timeoutS: 1200 }, { name: 'cargo-test', cmd: 'cargo test', timeoutS: 1200 });
  }
  return { setup: setup.join(' && ') || null, gates, notes };
}

/** Things a human must not miss in an agent-written diff, derived from the patch text itself. */
export function riskFlags(patch: string): string[] {
  const f = new Set<string>();
  for (const m of patch.matchAll(/^diff --git a\/(.+?) b\/(.+)\n(new file)?/gm)) {
    const p = m[2]!, added = !!m[3];
    if (/^\.(github|gitlab|circleci)\/|(^|\/)Jenkinsfile$/.test(p)) f.add('changes CI');
    if (/(^|\/)(\.husky|\.githooks|hooks)\//.test(p) || /(^|\/)\.(gitattributes|gitmodules|npmrc|envrc)$/.test(p)) f.add('changes Git hooks or tool config');
    if (/^\.(vscode|idea|claude|cursor|gemini|opencode)\//.test(p) || /(^|\/)(CLAUDE|AGENTS|GEMINI)\.md$/.test(p)) f.add('changes editor or agent instructions');
    if (/(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|bun\.lockb?|requirements[^/]*\.txt|pyproject\.toml|Cargo\.(toml|lock))$/.test(p)) f.add('changes dependencies or scripts');
    if (!added && /(^|\/)(tests?|__tests__)\/|[._](test|spec)\.|(^|\/)test_/.test(p)) f.add('changes existing tests');
  }
  if (/^new file mode 120000$|^new mode 120000$/m.test(patch)) f.add('adds a symlink');
  if (/^(new file )?mode 160000$|^index [0-9a-f]+\.\.[0-9a-f]+ 160000$/m.test(patch)) f.add('changes a submodule');
  if (/^GIT binary patch$/m.test(patch)) f.add('contains binary files');
  if (/^\+.*(\bpre|\bpost)install"\s*:/m.test(patch)) f.add('adds an install script');
  return [...f];
}
export function patchStat(patch: string) {
  let files = 0, add = 0, del = 0, body = false;
  for (const l of patch.split('\n')) {
    if (l.startsWith('diff --git ')) { files++; body = false; }
    else if (l.startsWith('@@')) body = true;
    else if (body && l[0] === '+') add++;
    else if (body && l[0] === '-') del++;
  }
  return { files, add, del };
}
