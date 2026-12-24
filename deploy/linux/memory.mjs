// Called only on a staged Linux restore. No network beyond the local Hindsight API.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync, renameSync, copyFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { userInfo } from 'node:os';
import { createClient, createConfig, sdk } from '@vectorize-io/hindsight-client';
import { defaultKeySource, lazyVault } from '@pi-lead-child/connections';
import { embeddingFingerprint, readServiceFile } from '@pi-lead-child/supervisor';
import { openDb } from '@pi-lead-child/store';

const [mode, root, binDir, port = '5432', uvx = '/usr/bin/uvx'] = process.argv.slice(2);
if (!root || !['prepare', 'verify'].includes(mode)) throw new Error('memory.mjs prepare DATA PG_BINDIR [PORT UVX] | verify DATA');
const dir = resolve(root);
const marker = join(dir, 'memory.restore-pending');
const config = join(dir, 'hindsight/service.json');
const original = config + '.source';
if (!existsSync(marker) || !existsSync(join(dir, 'hindsight/restore.dump'))) throw new Error('Expected a pending memory restore');
if (!existsSync(original)) copyFileSync(config, original);
const source = JSON.parse(readFileSync(original, 'utf8'));
const active = readServiceFile(dir);
if (!active || embeddingFingerprint(source.embedding) !== embeddingFingerprint(active.embedding)) throw new Error('Embedding mismatch');
const name = 'plc_hindsight_' + embeddingFingerprint(source.embedding);
if (mode === 'prepare') {
  if (!binDir || !existsSync(join(binDir, 'pg_restore')) || !existsSync(uvx) || !/^\d{1,5}$/.test(port) ||
      Number(port) > 65535 || !Number(port)) throw new Error('Check PostgreSQL and uvx paths and port');
  const service = { ...active, database: { kind: 'postgres', binDir: resolve(binDir), port },
    databaseUrl: 'postgresql://' + encodeURIComponent(userInfo().username) + '@127.0.0.1:' + port + '/' + name,
    uvx: resolve(uvx) };
  writeFileSync(config + '.new', JSON.stringify(service), { mode: 0o600 });
  renameSync(config + '.new', config);
  console.log('Restore the dump into an empty database as the service user:', name);
} else {
  if (active.database.kind !== 'postgres' || active.databaseUrl !==
      'postgresql://' + encodeURIComponent(userInfo().username) + '@127.0.0.1:' + active.database.port + '/' + name) {
    throw new Error('Run prepare with the target service identity first');
  }
  const key = join(dir, 'connections.key');
  if (!existsSync(key)) throw new Error('Missing vault key');
  const secrets = lazyVault(defaultKeySource(key, { env: { PLC_VAULT_KEY_SOURCE: 'file' } }))
    .open(readFileSync(join(dir, 'hindsight/secrets.sealed')), 'hindsight-secrets');
  if (!Number.isSafeInteger(active.port) || !secrets.apiKey) throw new Error('Invalid service');
  const client = createClient(createConfig({ baseUrl: 'http://127.0.0.1:' + active.port,
    headers: { authorization: 'Bearer ' + secrets.apiKey } }));
  const bank = url => 'hindsight.' + createHash('sha256').update(JSON.stringify(url)).digest('hex').slice(0, 8);
  const from = bank(source.databaseUrl);
  const to = bank(active.databaseUrl);
  const db = openDb(join(dir, 'plc.db'));
  try {
    const path = { bank_id: 'plc-lead' };
    const rows = db.prepare("SELECT document_id FROM memory_sync WHERE bank_index=? AND state='completed'").all(from);
    if (!rows.length && db.prepare("SELECT 1 FROM memory_sync WHERE state='completed' LIMIT 1").get()) {
      throw new Error('No matching source index, keep service stopped');
    }
    const stats = await sdk.getAgentStats({ client, path, signal: AbortSignal.timeout(15000) });
    if (!stats.response?.ok || !(stats.data?.total_documents >= rows.length)) throw new Error('Restored bank is unavailable or incomplete');
    for (const { document_id } of rows) {
      const result = await sdk.getDocument({ client, path: { ...path, document_id }, signal: AbortSignal.timeout(15000) });
      if (!result.response?.ok || !result.data) throw new Error('Missing memory document: ' + document_id);
    }
    db.transaction(() => {
      if (from !== to) {
        for (const table of ['memory_sync', 'memory_invalidations']) {
          db.prepare('UPDATE ' + table + ' SET bank_index=? WHERE bank_index=?').run(to, from);
        }
      }
    })();
    unlinkSync(marker);
    console.log('Verified completed documents:', rows.length);
  } finally { db.close(); }
}
