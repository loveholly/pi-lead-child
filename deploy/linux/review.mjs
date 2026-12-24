// Local, explicit application of a reviewed subset. The worker cannot request an apply.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { snapshot } from './workspace.mjs';
import { fingerprint, permitted, sha } from './worker-files.mjs';

const [config, run, flag, expected] = process.argv.slice(2);
if (!config || !/^[1-9]\d*$/.test(run) || (flag && (flag !== '--apply' || !expected))) {
  throw new Error('review.mjs CONFIG RUN [--apply REVIEW_SHA256]');
}
process.umask(0o077);
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const { repo, directory = join(dirname(resolve(config)), 'state'), base, include = [], mergeFiles } = json(config);
if (!Array.isArray(mergeFiles) || !mergeFiles.length) throw new Error('Configure mergeFiles on the original worker');
const dir = join(directory, 'run-' + run);
const statePath = join(dir, 'state.json');
const state = json(statePath);
const source = join(dir, 'origin.json');
if (state.phase !== 'ended' || state.result !== 'succeeded' || !state.returned || state.incomingFailed) {
  throw new Error('Requires a successful returned step');
}
function check() {
  const origin = json(source);
  if (origin.repo !== repo || origin.epoch >= state.epoch || origin.hash !== state.origin ||
      fingerprint(snapshot(repo, base, include, '')) !== origin.hash) throw new Error('Original checkout changed');
  if (json(statePath).request !== state.request ||
      fingerprint(snapshot(state.path, base, include, '')) !== state.returned) throw new Error('Returned checkout changed');
}
check();
const temp = mkdtempSync(join(tmpdir(), 'plc-review-'));
try {
  for (const name of mergeFiles) {
    for (const [prefix, root] of [['a', repo], ['b', state.path]]) {
      const file = permitted(root, mergeFiles, name);
      const dest = join(temp, prefix, name);
      mkdirSync(dirname(dest), { recursive: true });
      writeFileSync(dest, file.text, { mode: file.mode, flag: 'wx' });
    }
  }
  const diff = spawnSync('git', ['diff','--no-index','--no-prefix','--no-color','--no-ext-diff','--no-textconv',
    '--no-renames','--','a','b'], { cwd: temp, maxBuffer: 8 * 1024 * 1024 });
  if (diff.status === 0) throw new Error('No changes in mergeFiles');
  if (diff.status !== 1 || !diff.stdout.length || diff.error) throw new Error('Could not construct review');
  const patch = diff.stdout;
  const hash = sha(JSON.stringify([repo, run, state.epoch, state.origin, state.returned, sha(patch)]));
  const apply = (...options) => execFileSync('git', ['-c','core.hooksPath=/dev/null','apply','--whitespace=nowarn',...options,'-'],
    { cwd: repo, input: patch });
  check();
  apply('--check');
  if (flag) {
    if (hash !== expected) throw new Error('Review digest mismatch');
    check();
    apply();
    console.log('Applied only mergeFiles to the working tree. Check the remaining checkout before release.');
  } else {
    console.log('Only mergeFiles are included. Other files and commit history stay in the returned checkout.');
    console.log(patch.toString().replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, c => JSON.stringify(c).slice(1,-1)));
    console.log('Review SHA256 ' + hash);
  }
} finally { rmSync(temp, { recursive: true, force: true }); }
