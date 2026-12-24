import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultKeySource } from '@pi-lead-child/connections';
import { exportHostState, restoreHostState } from '@pi-lead-child/supervisor';

const [mode, data, pack, secret, extra] = process.argv.slice(2);
if (!data || !pack || !secret || !['backup', 'transfer', 'restore'].includes(mode)) {
  throw new Error('state.mjs backup|transfer|restore DATA PACK KEY [PG_DUMP_OR_PATH_MAP]');
}
const key = readFileSync(secret);
if (mode === 'restore') {
  const paths = extra ? JSON.parse(readFileSync(extra, 'utf8')) : {};
  console.log(await restoreHostState(pack, data, key, paths));
} else {
  const file = join(data, 'connections.key');
  const vault = defaultKeySource(file);
  const vaultKey = vault.read ? await vault.read() : existsSync(file) ? vault.load() : null;
  console.log(await exportHostState(data, pack, key, {
    vaultKey: vaultKey ?? undefined, postgresDump: extra, retire: mode === 'transfer',
  }));
}
