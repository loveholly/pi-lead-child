import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, copyFileSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const hex = /^[a-f0-9]{40}$|^[a-f0-9]{64}$/;
function git(cwd, args, options = {}) {
  return execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024, ...options,
  });
}
const text = (cwd, ...args) => git(cwd, args).toString().trim();
function temporary(fn) {
  const path = mkdtempSync(join(tmpdir(), 'plc-git-'));
  try { return fn(path); } finally { rmSync(path, { recursive: true, force: true }); }
}
export function snapshot(cwd, base, approved, context) {
  if (!hex.test(base) || typeof context !== 'string' || context.length > 32000) throw new Error('Invalid checkpoint');
  git(cwd, ['merge-base', '--is-ancestor', base, 'HEAD']);
  if (text(cwd, 'rev-parse', '--show-prefix') || text(cwd, 'ls-files', '-u') ||
      text(cwd, 'ls-files', '--stage').split('\n').some(line => line.startsWith('160000 '))) {
    throw new Error('Use the root of a resolved repository without submodules');
  }
  return temporary(dir => {
    const head = text(cwd, 'rev-parse', 'HEAD');
    const bundle = join(dir, 'history');
    if (head !== base) git(cwd, ['bundle', 'create', bundle, 'HEAD', '^' + base]);
    const extra = git(cwd, ['ls-files', '--others', '--exclude-standard', '-z']).toString().split('\0').filter(Boolean);
    for (const path of extra) {
      if (!approved.includes(path) || !lstatSync(join(cwd, path)).isFile()) throw new Error('Unapproved untracked path: ' + path);
    }
    const index = join(dir, 'index');
    copyFileSync(resolve(cwd, text(cwd, 'rev-parse', '--git-path', 'index')), index);
    const env = { ...process.env, GIT_INDEX_FILE: index, GIT_LITERAL_PATHSPECS: '1' };
    const diff = ['diff', '--binary', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--src-prefix=a/', '--dst-prefix=b/'];
    const staged = git(cwd, [...diff, '--cached', head], { env }).toString('base64');
    if (extra.length) git(cwd, ['add', '-N', '--', ...extra], { env });
    const unstaged = git(cwd, [...diff, '--ita-invisible-in-index'], { env }).toString('base64');
    const state = JSON.stringify({ base, head, context, staged, unstaged,
      history: head === base ? '' : readFileSync(bundle).toString('base64') });
    if (Buffer.byteLength(state) > 8 * 1024 * 1024) throw new Error('Checkpoint too large');
    return state;
  });
}

export function checkout(repo, parent, base, raw) {
  const data = JSON.parse(raw);
  if (!hex.test(base) || base !== data.base || typeof data.head !== 'string' || !hex.test(data.head)
    || typeof data.context !== 'string') throw new Error('Unknown base or checkpoint format');
  const path = mkdtempSync(join(parent, 'plc-work-'));
  git(parent, ['clone', '--no-hardlinks', '--no-checkout', '--', resolve(repo), path]);
  if (data.history) temporary(dir => {
    const file = join(dir, 'history');
    writeFileSync(file, Buffer.from(data.history, 'base64'));
    git(path, ['bundle', 'verify', file]);
    git(path, ['fetch', '--no-tags', file, 'HEAD']);
  });
  git(path, ['merge-base', '--is-ancestor', base, data.head]);
  git(path, ['checkout', '--detach', data.head]);
  for (const [index, patch] of [[true, data.staged], [false, data.unstaged]]) {
    if (patch) git(path, ['apply', ...(index ? ['--index'] : []), '--binary', '--whitespace=nowarn', '-'],
      { input: Buffer.from(patch, 'base64') });
  }
  return { path, context: data.context };
}
