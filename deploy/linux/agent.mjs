// Long-lived, outbound-only worker. A local config fixes the checkout, the
// shared Git base and the allowed executable. No server-supplied shell strings.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve, isAbsolute, dirname } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { fingerprint } from './worker-files.mjs';
import { snapshot, checkout } from './workspace.mjs';

const [config, flag] = process.argv.slice(2);
if (!config) throw new Error('agent.mjs CONFIG [--once]');
const root = dirname(resolve(config));
const { id, endpoint, keyFile = join(root, 'worker.key'), repo, directory = join(root, 'state'), base, command, pi, mergeFiles, include = [] } = JSON.parse(readFileSync(config, 'utf8'));
const url = new URL(endpoint);
if (endpoint !== url.origin || !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1'))) {
  throw new Error('Use an HTTPS origin or IPv4 loopback');
}
if (![repo, directory, keyFile].every(isAbsolute) || !/^[a-zA-Z0-9_-]{1,64}$/.test(id) ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base) || !Array.isArray(include) ||
    !include.every(v => typeof v === 'string') || [directory, keyFile].some(p => resolve(p) === resolve(repo) || resolve(p).startsWith(resolve(repo) + '/'))) {
  throw new Error('Check repo, base and private paths outside the repo');
}
if (command !== undefined && (!Array.isArray(command) || !command.every(v => typeof v === 'string') ||
    !command.length || !isAbsolute(command[0]))) throw new Error('Expected a local executable path and argv');
if (pi && command) throw new Error('Use either pi or command');
const executable = pi ? [process.execPath, join(import.meta.dirname, 'pi-agent.mjs'), resolve(config)] : command;
const token = readFileSync(keyFile, 'utf8').trim();
if (!/^[a-f0-9]{64}$/.test(token) || (statSync(keyFile).mode & 0o077)) throw new Error('Use a private 0600 worker key');
process.umask(0o077);
mkdirSync(directory, { recursive: true, mode: 0o700 });
const lock = new Database(join(directory, 'agent.lock'), { timeout: 0 });
lock.exec('BEGIN EXCLUSIVE');
const git = (cwd, ...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
  cwd, encoding: 'utf8', stdio: ['ignore','pipe','pipe'], timeout: 30000,
}).trim();
git(repo, 'cat-file', '-e', base + '^{commit}');
const digest = value => createHash('sha256').update(value).digest('hex');
const atomic = (file, data) => {
  const temp = file + '.' + randomUUID();
  writeFileSync(temp, data, { mode: 0o600, flag: 'wx', flush: true });
  renameSync(temp, file);
};
async function rpc(action, body = {}) {
  const response = await fetch(endpoint + '/v1/worker/agent', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ version: 1, id, base, action, ...body }),
  });
  if (!response.ok) throw new Error('Worker request rejected: ' + response.status);
  const result = await response.json();
  if (result.version !== 1) throw new Error('Unsupported worker version');
  return result;
}
function context(job, cwd, previous, previousResult) {
  const status = git(cwd, 'status', '--short', '--untracked-files=normal').slice(0, 4500);
  const head = git(cwd, 'rev-parse', 'HEAD');
  const previousSummary = previous?.trim().slice(0, 8500);
  return JSON.stringify({
    ...job.context, epoch: job.epoch, head, status, previousSummary, previousResult,
    instruction: 'Continue from the existing changes. Check prior progress before repeating any action. Never replay external actions automatically.',
  });
}
async function tick() {
  const { job } = await rpc('poll');
  if (!job) return;
  const { run, epoch, item } = job;
  if (![run, epoch, item].every(Number.isSafeInteger)) throw new Error('Invalid job');
  const dir = join(directory, 'run-' + run);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const origin = join(dir, 'origin.json');
  const file = join(dir, 'state.json');
  let state = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  function save(next) { atomic(file, JSON.stringify(next)); state = next; }
  if (flag === '--review-failed' && state.phase !== 'running') throw new Error('No interrupted command for this run');
  if (job.action === 'publish') {
    if (!job.initial && (state.epoch !== epoch || !state.claim || state.phase !== 'ended')) throw new Error('Missing completed segment');
    const cwd = job.initial ? repo : state.path;
    const next = join(dir, 'step-' + epoch, 'checkpoint.next.txt');
    const summary = !job.initial && existsSync(next) ? readFileSync(next, 'utf8') : undefined;
    const checkpoint = context(job, cwd, summary, job.initial ? undefined : state.result);
    const data = snapshot(cwd, base, include, checkpoint);
    // Refuse a moving target. A later poll retries while the order is valid.
    await wait(350);
    if (digest(snapshot(cwd, base, include, checkpoint)) !== digest(data)) throw new Error('Workspace changed during snapshot');
    if (job.initial && mergeFiles) atomic(origin, JSON.stringify({ repo, epoch, hash: fingerprint(data) }));
    await rpc('publish', { run, epoch, order: job.order, snapshot: data, claim: job.initial ? undefined : state.claim });
    console.log('Published ticket', item, 'epoch', epoch + 1);
    return;
  }
  if (job.action !== 'receive' && job.action !== 'recover') throw new Error('Invalid action');
  const step = join(dir, 'step-' + epoch);
  const ticket = join(step, 'ticket.json');
  const checkpoint = join(step, 'checkpoint.txt');
  if (job.action === 'receive' && state.epoch !== epoch) {
    if (digest(job.snapshot) !== job.digest) throw new Error('Invalid snapshot digest');
    mkdirSync(step, { recursive: true, mode: 0o700 });
    const work = checkout(repo, step, base, job.snapshot);
    atomic(ticket, JSON.stringify(job.ticket));
    atomic(checkpoint, work.context);
    const initial = mergeFiles && existsSync(origin) ? JSON.parse(readFileSync(origin, 'utf8')) : undefined;
    save({ epoch, path: work.path, origin: initial?.hash,
      incomingFailed: !!initial && JSON.parse(work.context).previousResult === 'failed', phase: 'prepared', request: randomUUID(), digest: job.digest });
  }
  if (state.epoch !== epoch) throw new Error('Restore the original worker state before continuing');
  if (state.phase === 'prepared') {
    const reply = await rpc('claim', { run, epoch, request: state.request, digest: state.digest });
    if (!reply.claim || reply.digest !== state.digest) throw new Error('Invalid receipt');
    save({ ...state, phase: 'claimed', claim: reply.claim });
  }
  if (state.phase === 'running') {
    // An interrupted parent cannot know the outcome of a child with external effects.
    if (flag !== '--review-failed' || process.argv[4] !== String(run) || process.argv[5] !== String(epoch)) {
      throw new Error('Inspect the interrupted command for run ' + run + ' epoch ' + epoch + '. No automatic replay.');
    }
    save({ ...state, phase: 'ended', result: 'failed' });
  }
  if (state.phase === 'claimed') {
    console.log('Received ticket', item, 'in', state.path);
    let ok = true;
    if (executable) {
      save({ ...state, phase: 'running' });
      const timer = setInterval(() => void rpc('heartbeat').catch(() => {}), 8000);
      try {
        ok = await new Promise(resolve => {
          const child = spawn(executable[0], executable.slice(1), { cwd: state.path, stdio: ['ignore', 'inherit', 'inherit'],
            env: { ...process.env, PLC_CHECKPOINT: checkpoint, PLC_TICKET_FILE: ticket } });
          child.once('error', () => resolve(false));
          child.once('exit', code => resolve(code === 0));
        });
      } finally { clearInterval(timer); }
    }
    let returned;
    if (ok && state.origin) {
      try { returned = fingerprint(snapshot(state.path, base, include, '')); }
      catch { console.error('Unable to seal returned checkout. Inspect manually.'); ok = false; }
    }
    save({ ...state, returned, phase: 'ended', result: ok ? 'succeeded' : 'failed' });
  }
  if (state.phase === 'ended') await rpc('report', { run, epoch, request: randomUUID(), claim: state.claim, result: state.result });
}
try {
  do {
    try { await tick(); }
    catch (err) {
      if (flag) throw err;
      console.error('Worker waiting:', String(err.message).split('\n')[0].slice(0, 180));
    }
    if (!flag) await wait(3500);
  } while (!flag);
} finally { lock.close(); }
