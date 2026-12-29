import { ControlPlaneClient, normalizeControlPlaneEndpoint, type ControlPlaneCredentials } from '@pi-lead-child/client';
import { parseSocketPairingUri, validGatewaySelection, type GatewayCapability } from '@pi-lead-child/protocol';
import { platformRandomBytes, platformSha256 } from '@/data/platformCrypto';
import { gatewayStore, previousSessionStore } from '@/data/platformCredentialStore';
import type { CompanionStateRuntime } from '@/state/runtime';

const gatewayListeners = new Set<() => void>();

export function subscribeToSavedGateway(listener: () => void): () => void {
  gatewayListeners.add(listener);
  return () => { gatewayListeners.delete(listener); };
}

export async function saveGateway(record: ControlPlaneCredentials): Promise<void> {
  await gatewayStore.save(record);
  for (const listener of gatewayListeners) listener();
}

export async function clearGateway(): Promise<void> {
  await gatewayStore.clear();
  for (const listener of gatewayListeners) listener();
}

export type GatewayOffer = {
  host: string;
  available: GatewayCapability[];
  legacy: boolean;
  replacing: boolean;
  grant(selection: GatewayCapability[], signal: AbortSignal): Promise<ControlPlaneCredentials>;
};

export async function inspectGateway(input: { uri: string } | { endpoint: string; code: string }, signal: AbortSignal): Promise<GatewayOffer> {
  // A pairing probe must never overwrite the chat client's current token.
  const client = new ControlPlaneClient({
    credentials: { async load() { return null; }, async save() {}, async clear() {} },
    randomBytes: platformRandomBytes, sha256: platformSha256,
  });
  const url = new URL('uri' in input ? parseSocketPairingUri(input.uri).endpoint : normalizeControlPlaneEndpoint(input.endpoint));
  if (url.username || url.password) throw new Error('invalid gateway');
  const capabilities = 'uri' in input ? await client.previewSocket(input.uri, signal)
    : await client.previewCode(input.endpoint, input.code, signal);
  const available: GatewayCapability[] = capabilities ?? ['session'];
  return {
    host: url.host, available, legacy: capabilities === null, replacing: !!await gatewayStore.load(),
    grant(selection, abort) {
      if (!validGatewaySelection(selection, available)) throw new Error('invalid selection');
      const requested = capabilities === null ? undefined : selection;
      return 'uri' in input ? client.pairSocket(input.uri, abort, requested)
        : client.pair(input.endpoint, input.code, abort, requested);
    },
  };
}

export async function activateGatewaySession(runtime: CompanionStateRuntime, gateway: ControlPlaneCredentials) {
  const active = await runtime.dependencies.credentials.load();
  if (active && active.accessToken !== gateway.accessToken && !await previousSessionStore.load()) {
    await previousSessionStore.save(active);
  }
  await runtime.activateGateway(gateway);
}
