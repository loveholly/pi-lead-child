import { registerDevice, type DeviceAdapter } from './devicePairing.ts';
import { parseSocketPairingUri, bytesToHex } from '@pi-lead-child/protocol';
import { ControlPlaneClient } from './controlPlaneClient.ts';
import { createJsonCredentialStore, type KeyValueStorage } from './credentialStore.ts';
import { discoverHost } from './discovery.ts';

export interface HostProfile { id: string; endpoint: string; instanceId: string | null; certificate?: true }
export interface Profiles { active: string; hosts: HostProfile[] }
const INDEX = 'plc.hosts.v1';
const ID = /^[a-f0-9]{32}$/;
const UUID = /^[a-f0-9-]{36}$/;
export const originalProfiles: Profiles = { active: '', hosts: [] };

export function hostEndpoint(uri: string): string {
  const url = new URL(parseSocketPairingUri(uri).endpoint);
  if (url.protocol !== 'wss:') throw new Error('Remote pairing requires WSS');
  url.protocol = 'https:';
  return url.toString().replace(/\/v1\/paired\/connect\/?$/, '');
}

export function hostProfiles(storage: KeyValueStorage,devices?:DeviceAdapter) {
  const credentials = (id: string) => {
    if (id && !ID.test(id)) throw new Error('Invalid host ID');
    return createJsonCredentialStore(storage, id ? 'plc.host.' + id : undefined);
  };
  const read = async (): Promise<Profiles> => {
    const raw = await storage.getItem(INDEX);
    if (raw === null) return originalProfiles;
    const data = JSON.parse(raw) as Profiles;
    if (!Array.isArray(data.hosts) || !data.hosts.every(h => h && typeof h.id === 'string' && ID.test(h.id)
      && typeof h.endpoint === 'string' && h.endpoint.startsWith('https://'))
      || (data.active !== '' && !data.hosts.some(h => h.id === data.active))) throw new Error('Invalid host list');
    return data;
  };
  const write = async (next: Profiles) => {
    await storage.setItem(INDEX, JSON.stringify(next));
    return next;
  };
  return {
    read, credentials,
    async select(id: string) {
      const list = await read();
      if (id) {
        const target = list.hosts.find(h => h.id === id);
        if (!target || (await credentials(id).load())?.baseUrl !== target.endpoint) throw new Error('Pair again');
      }
      return write({ ...list, active: id });
    },
    async forget(id: string) {
      const list = await read();
      if (!id || list.active === id) throw new Error('Cannot remove active host');
      const next = await write({ ...list, hosts: list.hosts.filter(h => h.id !== id) });
      await credentials(id).clear();
      if(list.hosts.find(h=>h.id===id)?.certificate)await devices?.forget(id);
      return next;
    },
    async pairDevice(uri:string,randomBytes:(n:number)=>Promise<Uint8Array>,onCode:(code:string)=>void,signal:AbortSignal) {
      if(!devices)throw Error('unsupported');
      const {profile:id,instanceId,credentials:record}=await registerDevice(devices,uri,randomBytes,onCode,signal);
      const store=credentials(id);
      try {
        const list=await read();
        await store.save(record);
        return await write({active:id,hosts:[...list.hosts,{id,endpoint:record.baseUrl,instanceId,certificate:true}]});
      } catch(error) {
        await store.clear().catch(()=>{});
        await devices.forget(id).catch(()=>{});
        throw error;
      }
    },
    async add(uri: string, randomBytes: (length: number) => Promise<Uint8Array>, signal?: AbortSignal) {
      const endpoint = hostEndpoint(uri);
      const { legacy, protocol } = await discoverHost(endpoint, fetch, signal);
      const id = bytesToHex(await randomBytes(16));
      const record = credentials(id);
      if (await record.load()) throw new Error('Duplicate ID');
      const client = new ControlPlaneClient({ credentials: record, randomBytes });
      try {
        const paired = await client.pairSocket(uri, signal);
        if (paired.baseUrl !== endpoint) throw new Error('Endpoint mismatch');
        let instanceId: string | null = null;
        if (!legacy) {
          const response = await fetch(endpoint + '/v1/host', {
            signal, redirect: 'error', credentials: 'omit', headers: { authorization: 'Bearer ' + paired.accessToken },
          });
          if (!response.ok) throw new Error('Host verification failed');
          const result = await response.json() as { instanceId: string; protocol: number };
          if (result.protocol !== protocol || !UUID.test(result.instanceId)) throw new Error('Invalid identity');
          instanceId = result.instanceId;
        }
        const list = await read();
        return await write({ ...list, hosts: [...list.hosts, { id, endpoint, instanceId }] });
      } catch (error) {
        await record.clear();
        throw error;
      }
    },
  };
}
