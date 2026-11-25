// 设置页「这台 Mac 的权限」卡的「打开系统设置」（工单 #541）。只有桌面 App 里的网页有这座桥
// （preload 的 window.bytezardLead.openPrivacySettings），浏览器和手机上没有，卡上只写去哪里开。
// 只传权限的名字，地址由桌面 App 的主进程定（desktop/src/main.ts 的 PRIVACY_SETTINGS_URLS）。
import type { HostPermissionIdDto } from '@pi-lead-child/protocol';

export type PrivacySettingsOpener = (id: HostPermissionIdDto) => Promise<boolean>;

export function privacySettingsFromBridge(value: unknown): PrivacySettingsOpener | undefined {
  if (typeof value !== 'function') return undefined;
  const open = value as (id: string) => Promise<unknown>;
  return async (id) => (await open(id)) === true;
}
