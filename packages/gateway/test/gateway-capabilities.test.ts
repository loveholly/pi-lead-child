import { join } from 'node:path';
import { WebSocket } from 'ws';
import { describe, expect, it, vi } from 'vitest';
import { tempDir } from '@pi-lead-child/core/testing';
import { ControlPlaneClient, remoteNotes, type ControlPlaneCredentials } from '@pi-lead-child/client';
import { buildSocketPairingUri } from '@pi-lead-child/protocol';
import {
  createPairing, DEFAULT_SCOPES, getOrCreateGatewayIdentity, getPairingStatus,
  listBindings, openDb, revokeBinding, saveNote, searchNotes,
} from '@pi-lead-child/store';
import { NotesMemory, type MemoryBackend } from '@pi-lead-child/engine';
import { startPairedServer } from '../src/paired-server.js';

async function fixture(backend: MemoryBackend | null = null) {
  const db = openDb(join(tempDir('plc-gateway-access-'), 'plc.db'));
  const chat = vi.fn(() => 'started' as const);
  const notesMemory = new NotesMemory(db, backend);
  const server = await startPairedServer({ db, notesMemory, chat, hello: () => ({}), log() {}, addClient: () => () => {} }, { port: 0 });
  const base = `http://127.0.0.1:${server.port}`;
  const socket = `ws://127.0.0.1:${server.port}`;
  const invite = (scopes?: string[]) => createPairing(db, { name: 'test device', kind: 'companion', scopes });
  const saved: ControlPlaneCredentials[] = [];
  const client = new ControlPlaneClient({ credentials: {
    async save(value) { saved.push(value); }, async load() { return saved.at(-1) ?? null; }, async clear() { saved.length = 0; },
  } });
  const post = (path: string, body: unknown, token?: string) => fetch(base + path, {
    method: 'POST', body: JSON.stringify(body), headers: {
      'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
  });
  return { db, notesMemory, base, socket, invite, saved, client, post, chat, async close() {
    await server.close(); await notesMemory.idle(); db.close();
  } };
}

describe('gateway pairing permissions', () => {
  it('recalls preferences by meaning, falls back to facts, and schedules only confirmed notes', async () => {
    const recall = vi.fn<MemoryBackend['recall']>();
    const remember = vi.fn<MemoryBackend['remember']>().mockResolvedValue(undefined);
    const f = await fixture({
      name: 'hindsight', recall, remember,
      async operation() { return { state: 'completed', error: null }; },
      async retryOperation() {}, async forget() {}, async stats() { return null; },
      async healthy() { return true; }, async invalidate() { throw new Error('unexpected mutation'); },
    });
    try {
      const id = f.notesMemory.save({ title: 'Review', content: 'Use short paragraphs', kind: 'preference', tags: [] });
      f.notesMemory.save({ title: 'Agreement', content: 'Wednesday handoff', kind: 'fact', tags: [] });
      const profile = f.notesMemory.save({ title: 'Private', content: 'Personal details', kind: 'profile', tags: [] });
      await f.notesMemory.idle();
      remember.mockClear();
      const reader = await f.client.pair(f.base, f.invite().code, undefined, ['memory:read']);
      const writer = await f.client.pair(f.base, f.invite().code, undefined, ['memory:append']);
      const path = '/v1/memory/notes/search';
      const query = 'editorial style';
      expect((await f.post(path, { query, conversation: ['private'] }, reader.accessToken)).status).toBe(400);
      expect((await f.post(path, { query }, writer.accessToken)).status).toBe(403);
      expect(recall).not.toHaveBeenCalled();
      const hit = { id: 'internal', text: 'Prefer concise prose', sourceKeys: [`note-${id}`],
        external: false, occurredAt: null, score: 1, type: 'world' as const };
      recall.mockResolvedValueOnce({ rerank: null, hits: [
        hit,
        { ...hit, id: 'mixed', sourceKeys: [...hit.sourceKeys, `note-${profile}`] },
        { ...hit, id: 'summary', type: 'observation', text: 'Keep it brief', sourceKeys: [] },
      ] });
      const notes = remoteNotes(reader);
      expect(await notes.search(query)).toEqual([
        { title: 'Review', content: hit.text }, { title: '', content: 'Keep it brief' },
      ]);
      expect(recall).toHaveBeenCalledWith(query, { limit: 10, signal: expect.anything() });
      recall.mockResolvedValueOnce({ hits: [], rerank: null });
      expect(await notes.search('Wednesday')).toEqual([]);
      recall.mockRejectedValueOnce(new Error('backend unavailable'));
      expect(await notes.search('Wednesday')).toEqual([{ title: 'Agreement', content: 'Wednesday handoff' }]);
      f.notesMemory.setUnavailable('offline');
      expect(await notes.search('paragraphs')).toEqual([{ title: 'Review', content: 'Use short paragraphs' }]);
      f.notesMemory.setUnavailable(null);
      const draft = { title: 'Travel', content: 'Take the train' };
      const preview = remoteNotes(writer).preview(draft);
      expect((await f.post('/v1/memory/notes/append', { ...draft, confirmed: true, kind: 'fact' }, writer.accessToken)).status).toBe(400);
      expect(remember).not.toHaveBeenCalled();
      await preview.confirm();
      await f.notesMemory.idle();
      expect(remember).toHaveBeenCalledTimes(1);
      expect(remember.mock.calls[0]?.[0]).toMatchObject({ kind: 'note', content: 'Travel\nTake the train' });
      recall.mockImplementationOnce(async () => { revokeBinding(f.db, reader.binding.id); return { hits: [hit], rerank: null }; });
      expect((await f.post(path, { query }, reader.accessToken)).status).toBe(401);
      expect((await f.post(path, { query }, reader.accessToken)).status).toBe(401);
      expect(recall).toHaveBeenCalledTimes(4);
    } finally { await f.close(); }
  });

  it('previews an encrypted invitation without redeeming it and rejects chat and event access for a notes device', async () => {
    const f = await fixture();
    try {
      const invitation = f.invite();
      const uri = buildSocketPairingUri({ endpoint: f.socket, pairingId: invitation.pairingId,
        pairingSecret: invitation.socketSecret, daemonPublicKey: getOrCreateGatewayIdentity(f.db).publicKey });
      expect(await f.client.previewSocket(uri)).toEqual(['session', 'memory:read', 'memory:append']);
      expect(getPairingStatus(f.db, invitation.pairingId)?.state).toBe('pending');
      expect(f.saved).toHaveLength(0);
      expect(listBindings(f.db)).toHaveLength(0);
      const record = await f.client.pairSocket(uri, undefined, ['memory:read', 'memory:append']);
      expect(record.binding.scopes).toEqual(['memory:read', 'memory:append']);
      const token = record.accessToken;
      for (const path of ['/v1/chat/send', '/v1/paired/ws-ticket', '/v1/memory/settings']) {
        expect((await f.post(path, {}, token)).status).toBe(403);
      }
      expect(f.chat).not.toHaveBeenCalled();
      const status = await new Promise<number | undefined>((resolve, reject) => {
        const ws = new WebSocket(`${f.socket}/v1/paired/events?protocol=2`, { headers: { authorization: `Bearer ${token}` } });
        ws.once('unexpected-response', (_, response) => { response.resume(); resolve(response.statusCode); });
        ws.once('open', () => { ws.close(); reject(new Error('unexpected event access')); });
        ws.once('error', reject);
      });
      expect(status).toBe(403);
      const notes = remoteNotes(record);
      saveNote(f.db, { title: 'private', content: 'orchard', kind: 'profile', tags: [] });
      const draft = { title: 'orchard', content: 'apple' };
      const preview = notes.preview(draft);
      expect(await notes.search('orchard')).toEqual([]);
      await preview.confirm();
      expect(await notes.search('orchard')).toEqual([draft]);
      for (const extra of [{ confirmed: false }, { id: 1 }, { kind: 'preference' }, { conversation: [] }]) {
        expect((await f.post('/v1/memory/notes/append', { ...draft, confirmed: true, ...extra }, token)).status).toBe(400);
      }
      expect(searchNotes(f.db, 'orchard', { kind: 'note' })).toHaveLength(1);
      revokeBinding(f.db, record.binding.id);
      expect((await f.post('/v1/memory/notes/search', { query: 'apple' }, token)).status).toBe(401);
      expect((await f.post('/v1/memory/notes/append', { ...draft, confirmed: true }, token)).status).toBe(401);
    } finally { await f.close(); }
  });

  it('rechecks the invitation and never silently widens an invalid selection', async () => {
    const f = await fixture();
    try {
      const { code } = f.invite(['memory:read']);
      expect(await f.client.previewCode(f.base, code)).toEqual(['memory:read']);
      for (const capabilities of [undefined, null, [], ['session'], ['memory:append'], ['admin'], ['memory:read', 'memory:read']]) {
        expect((await f.post('/v1/paired/grant', { pairing_code: code, capabilities })).status).toBe(400);
      }
      const read = await f.client.pair(f.base, code, undefined, ['memory:read']);
      expect((await f.post('/v1/memory/notes/append', {}, read.accessToken)).status).toBe(403);
      const write = await f.client.pair(f.base, f.invite().code, undefined, ['memory:append']);
      expect((await f.post('/v1/memory/notes/search', {}, write.accessToken)).status).toBe(403);
      revokeBinding(f.db, write.binding.id);
      expect(await remoteNotes(read).search('apple')).toEqual([]);
    } finally { await f.close(); }
  });

  it('retains legacy and shared session scopes and keeps existing devices active', async () => {
    const f = await fixture();
    try {
      const legacy = await f.client.pair(f.base, f.invite().code);
      const shared = await f.client.pair(f.base, f.invite().code, undefined, ['session']);
      for (const record of [legacy, shared]) {
        expect(record.binding.scopes).toEqual(legacy.binding.scopes);
        expect(record.binding.scopes).toContain('chat');
        expect(record.binding.scopes.every(scope => DEFAULT_SCOPES.includes(scope))).toBe(true);
        expect((await f.post('/v1/paired/ws-ticket', {}, record.accessToken)).status).toBe(201);
      }
    } finally { await f.close(); }
  });
});
