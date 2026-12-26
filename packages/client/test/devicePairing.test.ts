import { expect, it, vi } from 'vitest';
import { PROTOCOL_VERSION } from '@pi-lead-child/protocol';
import { deviceInvitation, hostProfiles, type DeviceAdapter } from '../src/index.ts';

const endpoint = 'https://gateway.example.com:47443';
const uri =
  'plc-pair://device?' +
  new URLSearchParams({ v: '1', endpoint, id: 'a'.repeat(32), secret: 'b'.repeat(64), pin: 'c'.repeat(64) });
const random = async (n: number) => new Uint8Array(n).fill(5);
const instanceId = '12345678-abcd-4333-baaa-123456789abc';
const token = 'e'.repeat(64);
function setup(protocol: number = PROTOCOL_VERSION) {
  const storage = new Map<string, string>();
  const forget = vi.fn(async () => {});
  const fetcher = vi.fn(async () => Response.json({ instanceId, protocol }));
  const adapter: DeviceAdapter = {
    enroll: async () => ({ token, binding: { id: 22, kind: 'companion', name: 'Phone', scopes: ['chat'] } }),
    forget,
    transport: () => ({
      fetch: fetcher,
      createWebSocket() {
        throw Error();
      },
    }),
  };
  const open = () =>
    hostProfiles(
      {
        async getItem(k) {
          return storage.get(k) ?? null;
        },
        async setItem(k, v) {
          storage.set(k, v);
        },
        async removeItem(k) {
          storage.delete(k);
        },
      },
      adapter,
    );
  return { storage, adapter, open, fetcher, forget };
}

it('rejects insecure, malformed or credential-bearing addresses before enrollment', () => {
  expect(deviceInvitation(uri).endpoint).toBe(endpoint);
  for (const input of [
    uri.replace('https', 'http'),
    uri.replace('gateway', 'user%40gateway'),
    uri.replace('pin=', 'pin=z'),
    uri.slice(0, -1),
    uri.replace('device', 'connect'),
  ]) {
    expect(() => deviceInvitation(input)).toThrow();
  }
});
it('uses the certificate client, persists selection across restarts and deletes key on forget', async () => {
  const { storage, open, fetcher, forget } = setup();
  const { active } = await open().pairDevice(uri, random, vi.fn(), new AbortController().signal);
  expect(fetcher).toHaveBeenCalledWith(
    endpoint + '/v1/host',
    expect.objectContaining({ headers: { authorization: 'Bearer ' + token } }),
  );
  const hosts = open();
  expect((await hosts.read()).hosts).toEqual([{ id: active, endpoint, instanceId, certificate: true }]);
  expect((await hosts.credentials(active).load())?.accessToken).toBe(token);
  expect(storage.get('plc.hosts.v1')).not.toContain(token);
  expect([...storage.values()].join('')).not.toContain(deviceInvitation(uri).secret);
  await hosts.select('');
  await hosts.forget(active);
  expect(forget).toHaveBeenCalledWith(active);
  expect(await hosts.credentials(active).load()).toBeNull();
});
it('discards keys on incompatible protocol or cancellation without switching the current host', async () => {
  const { adapter, open, storage, forget } = setup(-1);
  const controller = new AbortController();
  await expect(open().pairDevice(uri, random, vi.fn(), controller.signal)).rejects.toThrow('protocol');
  adapter.enroll = async () => {
    controller.abort();
    return { code: '123456' };
  };
  await expect(open().pairDevice(uri, random, vi.fn(), controller.signal)).rejects.toThrow('expired');
  expect(forget).toHaveBeenCalledTimes(2);
  expect(storage.size).toBe(0);
});

it('distinguishes failed first certificate use from enrollment and removes the unused key', async () => {
  const { open, storage, fetcher, forget } = setup();
  fetcher.mockRejectedValueOnce(new Error('native transport error'));
  await expect(open().pairDevice(uri, random, vi.fn(), new AbortController().signal)).rejects.toThrow('handshake');
  expect(forget).toHaveBeenCalledOnce();
  expect(storage.size).toBe(0);
});
