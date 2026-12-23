// Creates a small real Git repository for the end-to-end proof. Usage: bun tests/make-testbed.ts <dir>
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { must } from '../src/proc.ts';

export async function makeTestbed(dir: string) {
  rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });
  const put = (f: string, s: string) => { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), s); };
  put('package.json', JSON.stringify({ name: 'textkit', version: '1.0.0', type: 'module', private: true, scripts: { build: 'node scripts/build.mjs', lint: 'node scripts/lint.mjs', test: 'node --test' } }, null, 2) + '\n');
  put('.gitignore', 'node_modules/\ndist/\n');
  put('README.md', '# textkit\n\nSmall text utilities. One module per utility in `src/`, one test file per module in `test/`.\n\n- `slugify(text)`: URL slugs\n');
  put('src/slugify.js', `/** Turns text into a lowercase, hyphenated URL slug. */\nexport function slugify(text) {\n  return String(text)\n    .normalize('NFKD')\n    .replace(/[\\u0300-\\u036f]/g, '')\n    .toLowerCase()\n    .replace(/[^a-z0-9]+/g, '-')\n    .replace(/^-+|-+$/g, '');\n}\n`);
  put('test/slugify.test.js', `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { slugify } from '../src/slugify.js';\n\ntest('slugify', () => {\n  assert.equal(slugify('  Crème Brûlée! '), 'creme-brulee');\n  assert.equal(slugify('---'), '');\n});\n`);
  put('scripts/build.mjs', `import { cpSync, rmSync, readdirSync } from 'node:fs';\nrmSync('dist', { recursive: true, force: true });\ncpSync('src', 'dist', { recursive: true });\nfor (const f of readdirSync('dist')) await import('../dist/' + f);\nconsole.log('built', readdirSync('dist').length, 'modules');\n`);
  put('scripts/lint.mjs', `import { readdirSync, readFileSync } from 'node:fs';\nconst bad = [];\nfor (const f of readdirSync('src')) {\n  const s = readFileSync('src/' + f, 'utf8');\n  if (/\\bvar\\s/.test(s)) bad.push(f + ': use const or let, not var');\n  if (/console\\.log/.test(s)) bad.push(f + ': no console.log in src');\n  if (/export function/.test(s) && !/\\/\\*\\*/.test(s)) bad.push(f + ': exported functions need a JSDoc comment');\n}\nif (bad.length) { console.error(bad.join('\\n')); process.exit(1); }\nconsole.log('lint ok');\n`);
  const g = (...a: string[]) => must(['git', '-C', dir, ...a]);
  await g('init', '-q', '-b', 'main'); await g('config', 'user.name', 'Testbed'); await g('config', 'user.email', 'testbed@localhost');
  await g('add', '-A'); await g('commit', '-q', '-m', 'Initial textkit');
  return dir;
}
if (import.meta.main) console.log(await makeTestbed(resolve(process.argv[2] ?? 'testbed/textkit')));
