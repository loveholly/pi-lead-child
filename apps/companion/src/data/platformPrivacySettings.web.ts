import { privacySettingsFromBridge, type PrivacySettingsOpener } from '@/state/privacySettings';

// 桌面 App 里的网页：preload 给的 window.bytezardLead.openPrivacySettings（desktop/src/preload.ts）。浏览器里没有。
function bridge(): unknown {
  if (typeof window === 'undefined') return undefined;
  return (window as { bytezardLead?: { openPrivacySettings?: unknown } }).bytezardLead?.openPrivacySettings;
}

export const platformPrivacySettings: PrivacySettingsOpener | undefined = privacySettingsFromBridge(bridge());
