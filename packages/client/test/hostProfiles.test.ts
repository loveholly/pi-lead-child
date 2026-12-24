import { expect, it } from 'vitest';
import { hostProfiles, type KeyValueStorage } from '../src/index.ts';

function registry() {
  const values = new Map<string, string>();
  const storage: KeyValueStorage = {
    async getItem(key) { return values.get(key) ?? null; },
    async setItem(key, value) { values.set(key, value); },
    async removeItem(key) { values.delete(key); },
  };
  return { profiles: hostProfiles(storage), values };
}

it('keeps a pre-upgrade binding and isolates per-host credentials and selection', async () => {
  const { profiles, values } = registry();
  const old = { baseUrl: 'http://127.0.0.1:47130', accessToken: 'original', lastSeq: 21,
    binding: { id: 1, kind: 'companion', name: 'app', scopes: [] } };
  values.set('pi-lead-child.control-plane.v2', JSON.stringify(old));
  expect(await profiles.read()).toEqual({ active: '', hosts: [] });
  const id = 'a'.repeat(32);
  const endpoint = 'https://plc.example.com';
  values.set('plc.hosts.v1', JSON.stringify({ active: '', hosts: [{ id, endpoint, instanceId: null }] }));
  await expect(profiles.select(id)).rejects.toThrow();
  values.set('plc.host.' + id, JSON.stringify({ ...old, baseUrl: endpoint, accessToken: 'other', lastSeq: 1 }));
  await profiles.select(id);
  expect((await profiles.read()).active).toBe(id);
  expect((await profiles.credentials(id).load())?.lastSeq).toBe(1);
  await expect(profiles.forget(id)).rejects.toThrow();
  await profiles.select('');
  await profiles.forget(id);
  expect(await profiles.credentials(id).load()).toBeNull();
  expect(await profiles.credentials('').load()).toEqual(old);
});

it('rejects unknown or inconsistent host selections without changing the original profile', async () => {
  const { profiles, values } = registry();
  const id = 'b'.repeat(32);
  await expect(profiles.select(id)).rejects.toThrow();
  expect(values.size).toBe(0);
  values.set('plc.hosts.v1', JSON.stringify({ active: id, hosts: [] }));
  await expect(profiles.read()).rejects.toThrow();
  expect(() => profiles.credentials('../invalid')).toThrow();
});
