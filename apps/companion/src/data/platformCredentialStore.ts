import { createJsonCredentialStore, type KeyValueStorage } from '@pi-lead-child/client';

// 兜底实现：Metro 在 iOS/Android 上选 .native.ts，在 web 上选 .web.ts。
// 这个文件只给类型检查和 node 测试用，凭据只存在内存里。
const values = new Map<string, string>();
const memoryStorage: KeyValueStorage = {
  async getItem(key) { return values.get(key) ?? null; },
  async setItem(key, value) { values.set(key, value); },
  async removeItem(key) { values.delete(key); },
};

export const profileStorage = memoryStorage;
export const platformCredentialStore = createJsonCredentialStore(memoryStorage);
export const gatewayStore = createJsonCredentialStore(memoryStorage, 'plc.gateway.v1');
export const previousSessionStore = createJsonCredentialStore(memoryStorage, 'plc.previous-session.v1');
