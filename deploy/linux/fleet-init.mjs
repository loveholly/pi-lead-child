// Create credentials on the operator's machine. Each machine only needs its
// own subdirectory. The server config contains public metadata and hashes.
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';

const [destination, endpoint, workspace, base, localRepo, cloudRepo] = process.argv.slice(2);
if (!destination || !endpoint || ![workspace, localRepo, cloudRepo].every(v => v && isAbsolute(v)) ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(base) || new URL(endpoint).origin !== endpoint ||
    !/^https:\/\/|^http:\/\/127\.0\.0\.1(?::|$)/.test(endpoint)) {
  throw new Error('fleet-init.mjs NEW_DIR HTTPS_ORIGIN PRIMARY_WORKSPACE BASE_SHA LOCAL_REPO CLOUD_REPO');
}
mkdirSync(destination, { mode: 0o700 });
const write = (path, data) => writeFileSync(path, data, { mode: 0o600, flag: 'wx' });
function issue(id, repo) {
  const dir = join(destination, id);
  mkdirSync(dir, { mode: 0o700 });
  const token = randomBytes(32).toString('hex');
  write(join(dir, 'worker.key'), token);
  write(join(dir, 'agent.json'), JSON.stringify({ id, endpoint, base, repo, include: [] }, null, 2) + '\n');
  return { id, sha256: createHash('sha256').update(token).digest('hex') };
}
const pair = { workspace, base, local: issue('local', localRepo), cloud: issue('cloud', cloudRepo) };
write(join(destination, 'fleet.json'), JSON.stringify([pair], null, 2) + '\n');
console.log('Created fleet.json and private local/ and cloud/ configs. Add a command on each worker that should execute code.');
