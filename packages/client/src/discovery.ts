import { PROTOCOL_VERSION } from '@pi-lead-child/protocol';

export function commonProtocol(remote: unknown, local: readonly number[] = [PROTOCOL_VERSION]): number {
  if (!Array.isArray(remote) || !remote.every(v => Number.isSafeInteger(v) && v > 0)) {
    throw new Error('Invalid protocol list');
  }
  const selected = Math.max(...local.filter(v => remote.includes(v)));
  if (!Number.isFinite(selected)) throw new Error('No compatible gateway protocol');
  return selected;
}

// Discovery carries no authentication. Never retry a failed TLS/auth request as legacy.
export async function discoverHost(base: string, request: (url: string, init: RequestInit) => Promise<Response> = fetch,
  signal?: AbortSignal): Promise<{ protocol: number; legacy: boolean }> {
  const url = new URL(base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) {
    throw new Error('Invalid host URL');
  }
  const get = (path: string) => request(base.replace(/\/+$/, '') + path, {
    signal, credentials: 'omit', redirect: 'error', cache: 'no-store',
  });
  const discovery = await get('/v1/discovery');
  if (discovery.status === 404) {
    const health = await get('/v1/health');
    if (!health.ok) throw new Error('Unavailable gateway');
    const info = await health.json() as { ok?: boolean; protocolVersion?: unknown };
    if (info?.ok !== true) throw new Error('Invalid legacy gateway');
    return { protocol: commonProtocol([info.protocolVersion]), legacy: true };
  }
  if (!discovery.ok) throw new Error('Discovery failed: ' + discovery.status);
  const info = await discovery.json() as { protocols?: unknown };
  return { protocol: commonProtocol(info?.protocols), legacy: false };
}
