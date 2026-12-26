import { PROTOCOL_VERSION, bytesToHex } from '@pi-lead-child/protocol';
import type { BindingDto } from '@pi-lead-child/protocol';
import type { ControlPlaneSocket } from './controlPlaneClient.ts';

export function deviceInvitation(input: string) {
  if (input.length > 1024) throw Error('invitation');
  const uri = new URL(input);
  const q = uri.searchParams;
  const endpoint = q.get('endpoint') ?? '';
  const url = new URL(endpoint);
  const pin = q.get('pin') ?? '',
    id = q.get('id') ?? '',
    secret = q.get('secret') ?? '';
  if (
    uri.protocol !== 'plc-pair:' ||
    uri.host !== 'device' ||
    uri.username ||
    uri.password ||
    uri.pathname ||
    uri.hash ||
    [...q.keys()].sort().join(',') !== 'endpoint,id,pin,secret,v' ||
    q.get('v') !== '1' ||
    url.protocol !== 'https:' ||
    Number(url.port) < 1024 ||
    url.hostname === '0.0.0.0' ||
    url.origin !== endpoint ||
    !/^[a-z0-9][a-z0-9.-]{0,252}$/.test(url.hostname) ||
    !/^[a-f0-9]{64}$/.test(pin) ||
    !/^[a-f0-9]{32}$/.test(id) ||
    !/^[a-f0-9]{64}$/.test(secret)
  )
    throw Error('invitation');
  return { endpoint, pin, id, secret };
}
export type DeviceTransport = {
  fetch: typeof fetch;
  createWebSocket: (url: string) => ControlPlaneSocket;
};
export type DeviceAdapter = {
  enroll: (
    profile: string,
    invitation: ReturnType<typeof deviceInvitation>,
  ) => Promise<{ code: string } | { token: string; binding: BindingDto }>;
  transport: (profile: string) => DeviceTransport;
  forget: (profile: string) => Promise<void>;
};

export async function registerDevice(
  adapter: DeviceAdapter,
  uri: string,
  randomBytes: (n: number) => Promise<Uint8Array>,
  onCode: (code: string) => void,
  signal: AbortSignal,
) {
  const invitation = deviceInvitation(uri);
  const profile = bytesToHex(await randomBytes(16));
  const deadline = Date.now() + 900_000;
  const check = () => {
    if (signal.aborted || Date.now() >= deadline) throw Error('expired');
  };
  try {
    while (true) {
      check();
      const reply = await adapter.enroll(profile, invitation);
      check();
      if ('code' in reply) {
        if (!/^\d{6}$/.test(reply.code)) throw Error('code');
        onCode(reply.code);
        await new Promise((resolve) => setTimeout(resolve, 1500));
        continue;
      }
      if (
        !/^[a-f0-9]{64}$/.test(reply.token) ||
        !Number.isSafeInteger(reply.binding?.id) ||
        typeof reply.binding.name !== 'string' ||
        reply.binding.kind !== 'companion' ||
        !Array.isArray(reply.binding.scopes)
      )
        throw Error('identity');
      const { endpoint } = invitation;
      let response: Response;
      try {
        response = await adapter.transport(profile).fetch(endpoint + '/v1/host', {
          signal,
          headers: { authorization: 'Bearer ' + reply.token },
        });
      } catch {
        check();
        throw Error('handshake');
      }
      if (!response.ok) throw Error('handshake');
      const { instanceId, protocol } = await response.json();
      if (protocol !== PROTOCOL_VERSION || !/^[a-f0-9-]{36}$/.test(instanceId)) throw Error('protocol');
      check();
      return {
        profile,
        instanceId,
        credentials: { baseUrl: endpoint, accessToken: reply.token, binding: reply.binding, lastSeq: 0 },
      };
    }
  } catch (e) {
    await adapter.forget(profile).catch(() => {});
    throw e;
  }
}
