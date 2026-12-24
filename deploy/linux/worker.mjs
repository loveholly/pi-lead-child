// One explicitly configured, operator-approved execution segment per invocation.
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import Database from 'better-sqlite3';
import { resolve, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { spawnSync } from 'node:child_process';
import { snapshot, checkout } from './workspace.mjs';

const [operation, config] = process.argv.slice(2);
if (!config) throw new Error('worker.mjs status|offer|send|receive|wait|return|retry|review CONFIG [EPOCH]');
const { id, endpoint, keyFile, base, repo, directory, target, include = [], command } = JSON.parse(readFileSync(config, 'utf8'));
const url = new URL(endpoint);
if (endpoint !== url.origin || (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1'))) {
  throw new Error('Use an HTTPS origin or IPv4 loopback');
}
const key = readFileSync(keyFile, 'utf8').trim();
const dir = resolve(directory);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const lock = new Database(join(dir, 'worker.lock'), { timeout: 0 });
lock.exec('BEGIN EXCLUSIVE');
const journal = join(dir, 'transfer.json');
const contextFile = join(dir, 'checkpoint.txt');
const ticketFile = join(dir, 'ticket.json');
const read = () => existsSync(journal) ? JSON.parse(readFileSync(journal, 'utf8')) : {};
function save(next) {
  const temp = journal + '.' + randomUUID();
  writeFileSync(temp, JSON.stringify(next), { mode: 0o600, flag: 'wx' });
  renameSync(temp, journal);
}
const hash = value => createHash('sha256').update(value).digest('hex');
async function rpc(payload) {
  const response = await fetch(endpoint + '/v1/worker/handoff', {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: JSON.stringify({ version: 1, ...payload }),
  });
  if (!response.ok) throw Object.assign(new Error('Worker operation rejected: ' + response.status), { status: response.status });
  const result = await response.json();
  if (result.version !== 1) throw new Error('Unsupported worker version');
  return result;
}
async function commit(pending, path) {
  const result = await rpc(pending);
  if (pending.action === 'claim') {
    if (!result.claim || result.digest !== pending.digest) throw new Error('Claim was not acknowledged');
    save({ path, epoch: result.epoch, claim: result.claim });
    console.log('Checked out:', path);
  } else {
    save({ epoch: result.epoch });
    console.log(result.phase, result.epoch);
  }
}
async function mutate(action, path) {
  const pending = { ...action, request: randomUUID() };
  save({ pending, path, before: state });
  try { await commit(pending, path); }
  catch (error) {
    // A definite rejection did not commit. On transport failure keep the exact request for retry.
    if ([400, 403, 409, 413].includes(error.status)) save(state);
    throw error;
  }
}
async function report(current) {
  await rpc({ action: 'report', request: randomUUID(), epoch: current.epoch, claim: current.claim,
    result: current.exit === 0 ? 'succeeded' : 'failed' });
}
const state = read();
if (operation === 'status') console.log(await rpc({ action: 'status' }));
else if (operation === 'retry' && state.pending) {
  const pending = state.pending;
  try { await commit(pending, state.path); }
  catch (error) {
    if (error.status !== 409 || pending.action !== 'publish') throw error;
    const info = await rpc({ action: 'status' });
    // The destination may already have claimed the upload, or even sent it
    // back. Never resend a superseded snapshot or acquire a claim via status.
    const received = info.epoch === pending.epoch + 1 && info.phase === 'claimed' &&
      info.target === pending.target && info.digest === pending.digest;
    const returning = info.epoch > pending.epoch + 1 && info.phase === 'ready' && info.target === id;
    if (!received && !returning) {
      if (info.epoch === pending.epoch && state.before) save(state.before);
      throw error;
    }
    save({ epoch: info.epoch });
    console.log('Reconciled upload:', info.phase, info.epoch);
  }
}
else if (operation === 'retry' && state.claim && state.exit !== undefined) await report(state);
else if (operation === 'review' && state.claim && (state.running || state.exit !== 0) && process.argv[4] === String(state.epoch)) {
  const info = await rpc({ action: 'status' });
  if (info.phase !== 'claimed' || info.epoch !== state.epoch || info.target !== id) throw new Error('Stale checkout');
  save({ ...state, running: false, reviewed: true });
  console.log('Review recorded. No command was started.');
}
else if (state.pending || state.running) throw new Error('Inspect the interrupted operation before continuing');
else if (operation === 'send' || operation === 'offer') {
  if (!state.reviewed && (state.exit === null || state.exit > 0)) throw new Error('Review failed execution before a handoff');
  const data = snapshot(state.path ?? repo, base, include, readFileSync(contextFile, 'utf8'));
  const proposal = { epoch: state.epoch ?? 0, target, digest: hash(data), claim: state.claim };
  let offer;
  if (operation === 'offer') {
    offer = randomUUID();
    await rpc({ ...proposal, request: offer, action: 'offer' });
    console.log('Approve this transfer in Settings > Hosts:', offer, 'SHA-256:', proposal.digest);
    while (!(await rpc({ ...proposal, request: offer, action: 'check' })).accepted) await wait(2500);
  }
  await mutate({ ...proposal, action: 'publish', snapshot: data, offer }, state.path ?? repo);
} else if (operation === 'receive' || operation === 'wait') {
  if (state.claim) throw new Error('Already owns a checkout');
  if (command !== undefined && (!Array.isArray(command) || !command.length || !command.every(v => typeof v === 'string') ||
      !command[0].startsWith('/'))) throw new Error('Use an absolute executable and an argv array');
  if (operation === 'wait') {
    while (true) {
      const info = await rpc({ action: 'status' });
      if (info.phase === 'ready' && info.target === id) break;
      await wait(3000);
    }
  }
  const task = await rpc({ action: 'fetch' });
  if (hash(task.snapshot) !== task.digest) throw new Error('Invalid snapshot');
  const { path, context } = checkout(repo, dir, base, task.snapshot);
  writeFileSync(contextFile, context, { mode: 0o600 });
  writeFileSync(ticketFile, JSON.stringify(task.ticket), { mode: 0o600 });
  await mutate({ action: 'claim', epoch: task.epoch, digest: task.digest }, path);
  // Only a local, preconfigured executable. No commands come from the other worker.
  if (command) {
    const current = read();
    save({ ...current, running: true });
    const result = spawnSync(command[0], command.slice(1), { cwd: path, stdio: 'inherit',
      env: { ...process.env, PLC_CHECKPOINT: contextFile, PLC_TICKET_FILE: ticketFile } });
    save({ ...current, exit: result.status });
    await report(read());
    if (result.error || result.status !== 0) throw new Error('Command stopped. Inspect the checkout before sending it back.');
  }
} else if (operation === 'return' && state.claim) {
  if (!state.reviewed && (state.exit === null || state.exit > 0)) throw new Error('Review failed execution before returning');
  await mutate({ action: 'return', epoch: state.epoch, claim: state.claim }, state.path);
} else throw new Error('Invalid worker operation');
