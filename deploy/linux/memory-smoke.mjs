// Offline verification of transport, sealing, restore gate and the SDK contract.
// The HTTP fixture stands in for Hindsight. It does not test pg_restore or embeddings.
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtempSync, existsSync, writeFileSync, readFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { openDb } from '@pi-lead-child/store';
import { lazyVault } from '@pi-lead-child/connections';

const run = (script, ...args) => promisify(execFile)(process.execPath, ['--import', 'tsx', 'deploy/linux/' + script + '.mjs', ...args],
  { env: { ...process.env, PLC_VAULT_KEY_SOURCE: 'file' }, timeout: 30000 });
const root = mkdtempSync(join(tmpdir(), 'plc-memory-'));
const apiKey = randomBytes(24).toString('hex');
let complete = false;
let reads = 0;
const server = createServer((req, res) => {
  if (req.headers.authorization !== 'Bearer ' + apiKey) return res.writeHead(401).end();
  res.setHeader('content-type', 'application/json');
  if (req.url === '/v1/default/banks/plc-lead/stats') return res.end('{"total_documents":1}');
  if (req.url === '/v1/default/banks/plc-lead/documents/note-1') {
    reads++;
    if (complete) return res.end('{"id":"note-1"}');
  }
  res.writeHead(404).end('{}');
});
const bank = url => 'hindsight.' + createHash('sha256').update(JSON.stringify(url)).digest('hex').slice(0, 8);
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const src = join(root, 'source'), target = join(root, 'target'), pack = join(root, 'backup');
  const dump = join(root, 'fixture.dump'), key = join(root, 'key');
  mkdirSync(join(src, 'hindsight'), { recursive: true });
  const vault = randomBytes(32);
  writeFileSync(key, randomBytes(32));
  writeFileSync(dump, 'PGDMP fixture');
  writeFileSync(join(src, 'connections.key'), vault.toString('hex'));
  const databaseUrl = 'pg0://test:5050';
  writeFileSync(join(src, 'hindsight/service.json'), JSON.stringify({
    databaseUrl, database: { kind: 'pg0' }, port: server.address().port,
    embedding: { provider: 'openai', model: 'test', baseUrl: 'https://example.com', dimensions: 12 },
  }));
  writeFileSync(join(src, 'hindsight/secrets.sealed'), lazyVault({ load: () => vault }).seal({ apiKey }, 'hindsight-secrets'));
  const db = openDb(join(src, 'plc.db'));
  db.prepare("INSERT INTO memory_sync (bank_index, document_id, fingerprint, operation_id, state) VALUES (?, 'note-1', 'v1', 'op1', 'completed')")
    .run(bank(databaseUrl));
  db.close();
  await run('state', 'backup', src, pack, key, dump);
  await run('state', 'restore', target, pack, key);
  writeFileSync(join(root, 'pg_restore'), '');
  await run('memory', 'prepare', target, root, '5432', process.execPath);
  await assert.rejects(run('memory', 'verify', target), /Missing memory document/);
  assert.ok(existsSync(join(target, 'memory.restore-pending')));
  complete = true;
  await run('memory', 'verify', target);
  assert.equal(reads, 2);
  assert.ok(!existsSync(join(target, 'memory.restore-pending')));
  const restored = openDb(join(target, 'plc.db'));
  const service = JSON.parse(readFileSync(join(target, 'hindsight/service.json'), 'utf8'));
  assert.equal(restored.prepare('SELECT bank_index FROM memory_sync').get().bank_index, bank(service.databaseUrl));
  restored.close();
  console.log('Memory fixture passed');
} finally {
  server.close();
  rmSync(root, { recursive: true, force: true });
}
