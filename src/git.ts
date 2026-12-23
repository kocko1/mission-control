import { createHash } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { HOME } from './config.ts';
import { exec, must, Mutex } from './proc.ts';
import { id } from './db.ts';

/** Agent-written content may include hook directories a repo points core.hooksPath at, so host git never runs hooks. */
const SAFE = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'gc.auto=0', '-c', 'protocol.file.allow=always'];
const git = (cwd: string, args: string[], opt: { input?: string; env?: Record<string, string> } = {}) => must(['git', ...SAFE, '-C', cwd, ...args], opt);
const tryGit = (cwd: string, args: string[], opt: { input?: string; env?: Record<string, string> } = {}) => exec(['git', ...SAFE, '-C', cwd, ...args], opt);

export class Conflict extends Error {}
const locks = new Map<string, Mutex>();
export const repoLock = (repo: string) => { let m = locks.get(repo); if (!m) locks.set(repo, m = new Mutex()); return m; };

export async function inspect(path: string) {
  const abs = resolve(path);
  if (!existsSync(abs)) throw new Error(`No such folder: ${abs}`);
  const top = await tryGit(abs, ['rev-parse', '--show-toplevel']);
  if (top.code) throw new Error(`${abs} is not a Git repository`);
  const repo = resolve(top.out.trim());
  if ((await tryGit(repo, ['rev-parse', '--verify', 'HEAD'])).code) throw new Error(`${repo} has no commits yet; commit something first`);
  const current = (await tryGit(repo, ['symbolic-ref', '--short', 'HEAD'])).out.trim();
  const branches = (await git(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).split('\n').filter(Boolean);
  return { repo, current: current || branches[0] || '', branches };
}

/**
 * All speculative work (stacked bases, merge candidates) happens in a private bare mirror,
 * so a destroyed subtask never leaves an object, ref or file in the user's repository.
 */
export class Mirror {
  readonly dir: string;
  constructor(readonly repo: string) { this.dir = join(HOME, 'repos', createHash('sha1').update(repo.toLowerCase()).digest('hex').slice(0, 12) + '.git'); }
  async sync() {
    if (!existsSync(join(this.dir, 'HEAD'))) await must(['git', 'init', '-q', '--bare', this.dir]);
    await git(this.dir, ['fetch', '-q', '--no-tags', '--prune', '--force', this.repo, '+refs/heads/*:refs/heads/up/*']);
  }
  tip = async (branch: string) => (await git(this.dir, ['rev-parse', '--verify', `refs/heads/up/${branch}^{commit}`])).trim();
  setRef = (name: string, sha: string) => git(this.dir, ['update-ref', `refs/heads/uao/${name}`, sha]);
  delRef = (name: string) => tryGit(this.dir, ['update-ref', '-d', `refs/heads/uao/${name}`]);

  /** Commits `patch` on top of `parent` without any working tree. Throws Conflict when it does not apply. */
  async commitPatch(parent: string, patch: string, message: string): Promise<string> {
    const index = join(HOME, 'tmp', `idx-${id()}`), env = { GIT_INDEX_FILE: index };
    try {
      await git(this.dir, ['read-tree', parent], { env });
      const a = await tryGit(this.dir, ['apply', '--cached', '--3way', '--whitespace=nowarn', '-'], { input: patch, env });
      if (a.code) throw new Conflict(a.err.trim().slice(-2000));
      const tree = (await git(this.dir, ['write-tree'], { env })).trim();
      const ident = (await tryGit(this.repo, ['config', 'user.email'])).out.trim();
      const name = (await tryGit(this.repo, ['config', 'user.name'])).out.trim();
      const who = { GIT_AUTHOR_NAME: name || 'uao', GIT_AUTHOR_EMAIL: ident || 'uao@localhost', GIT_COMMITTER_NAME: name || 'uao', GIT_COMMITTER_EMAIL: ident || 'uao@localhost' };
      return (await git(this.dir, ['commit-tree', tree, '-p', parent], { input: message, env: who })).trim();
    } finally { rmSync(index, { force: true }); rmSync(index + '.lock', { force: true }); }
  }

  /** Shallow bare copy of one commit's history, for seeding a sandbox. Caller deletes the folder. */
  async slice(sha: string): Promise<string> {
    const n = `slice-${id()}`, dir = join(HOME, 'tmp', n + '.git');
    await this.setRef(n, sha);
    try { await must(['git', ...SAFE, 'clone', '-q', '--bare', '--depth', '50', '--single-branch', '-b', `uao/${n}`, 'file:///' + this.dir.replaceAll('\\', '/'), dir]); }
    finally { await this.delRef(n); }
    return dir;
  }

  /** Fast-forwards the user's branch to a verified commit. Refuses rather than touching conflicting local edits. */
  async publish(branch: string, expected: string, commit: string) {
    const now = (await git(this.repo, ['rev-parse', `refs/heads/${branch}`])).trim();
    if (now !== expected) throw new Error(`${branch} moved while the merge was being verified; try again`);
    await this.setRef('publish', commit);
    await git(this.repo, ['fetch', '-q', '--no-tags', '--no-write-fetch-head', this.dir, 'refs/heads/uao/publish']);
    await this.delRef('publish');
    let wt = '', checkedOut = '';
    for (const l of (await git(this.repo, ['worktree', 'list', '--porcelain'])).split('\n')) {
      if (l.startsWith('worktree ')) wt = l.slice(9);
      if (l === `branch refs/heads/${branch}`) checkedOut = wt;
    }
    if (checkedOut) await git(checkedOut, ['merge', '-q', '--ff-only', commit]);
    else await git(this.repo, ['update-ref', `refs/heads/${branch}`, commit, expected]);
  }
}
