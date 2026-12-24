// Run once on the operator's machine. Transfer each key to its worker separately.
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [runId, destination, source = 'mac', remote = 'arm'] = process.argv.slice(2);
const run = Number(runId);
if (!Number.isSafeInteger(run) || run < 1 || !destination || source === remote ||
    ![source, remote].every(id => /^[a-zA-Z0-9_-]{1,64}$/.test(id))) {
  throw new Error('worker-init.mjs RUN_ID NEW_PRIVATE_DIRECTORY [SOURCE_ID REMOTE_ID]');
}
mkdirSync(destination, { mode: 0o700 });
const write = (name, data) => writeFileSync(join(destination, name), data, { mode: 0o600, flag: 'wx' });
const grants = [source, remote].map(id => {
  const key = randomBytes(32).toString('hex');
  write(id + '.key', key);
  return { id, run, publish: id === source, requireApproval: true, sha256: createHash('sha256').update(key).digest('hex') };
});
write('grants.json', JSON.stringify(grants, null, 2) + '\n');
console.log('Created grants.json for the server and two private worker keys. Both directions require approval.');
