// node --import tsx deploy/linux/smoke.mjs, after the build. No user settings or tokens.
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { openDb, saveNote, getNote } from '@pi-lead-child/store';
import { ControlPlaneClient, discoverHost } from '@pi-lead-child/client';

const home = mkdtempSync(join(tmpdir(), 'plc-smoke-'));
const data = join(home, 'data');
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const probe = createServer();
probe.listen(0, '127.0.0.1');
await once(probe, 'listening');
const { port } = probe.address();
await new Promise(resolve => probe.close(resolve));
const base = 'http://127.0.0.1:' + port;
let token, instance;
async function cycle() {
  const child = spawn(process.execPath, ['apps/daemon/dist/supervisor.mjs'], {
    env: {
      HOME: home, PATH: process.env.PATH, SHELL: '/bin/sh', LANG: 'C.UTF-8',
      PLC_OPERATOR_PUBLIC_KEY: publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
      PLC_EXTENSION_SYNC: 'off', PLC_GATEWAY_HOST: '127.0.0.1', PLC_GATEWAY_PORT: String(port),
      PLC_DATA_DIR: data, PLC_VAULT_KEY_SOURCE: 'file', PLC_ALLOW_LOOPBACK_AUTO_PAIR: '0',
    }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output = (output + chunk).slice(-2500); });
  const exit = once(child, 'exit');
  try {
    for (let n = 0; n < 120; n++) {
      if (child.exitCode !== null) throw new Error('supervisor exited');
      if (await fetch(base + '/v1/health').then(r => r.ok, () => false)) break;
      await delay(500);
    }
    assert.equal((await discoverHost(base)).protocol, 2);
    if (!token) {
      const nonce = randomBytes(24).toString('hex');
      const time = Date.now();
      const name = 'Test phone', endpoint = 'wss://test.example.com';
      const signature = sign(null, Buffer.from(JSON.stringify(['plc-invite-v1', name, endpoint, nonce, time])), privateKey).toString('base64');
      const send = () => fetch(base + '/v1/operator/invite', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, endpoint, nonce, time, signature }) });
      const response = await send();
      assert.equal(response.status, 201);
      assert.equal((await send()).status, 403);
      const { uri } = await response.json();
      // This test targets the loopback transport behind a TLS terminator.
      const client = new ControlPlaneClient({
        credentials: { load: async () => null, save: async () => {}, clear: async () => {} },
        createWebSocket: () => new WebSocket('ws://127.0.0.1:' + port + '/v1/paired/connect'),
      });
      const result = await client.pairSocket(uri);
      assert.ok(result.binding.scopes.includes('approvals:respond'));
      token = result.accessToken;
      await assert.rejects(client.pairSocket(uri));
    }
    const response = await fetch(base + '/v1/host', { headers: { authorization: 'Bearer ' + token } });
    assert.equal(response.status, 200);
    const info = await response.json();
    if (instance) assert.equal(info.instanceId, instance);
    instance = info.instanceId;
    assert.ok(instance);
  } catch (error) {
    console.error(output.replaceAll(home, '~'));
    throw error;
  } finally {
    child.kill('SIGTERM');
    await exit;
  }
}
try {
  await cycle();
  const file = join(data, 'plc.db');
  const db = openDb(file);
  const id = saveNote(db, { title: 'Smoke', content: 'Run tests', tags: [], kind: 'preference' });
  db.close();
  await cycle();
  const restored = openDb(file);
  assert.equal(getNote(restored, id)?.content, 'Run tests');
  restored.close();
  console.log(process.platform, process.arch, 'OK: restart, discovery, signed pairing, replay rejection, SQLite preferences');
} finally {
  rmSync(home, { recursive: true, force: true });
}
