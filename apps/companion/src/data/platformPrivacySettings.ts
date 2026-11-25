import type { PrivacySettingsOpener } from '@/state/privacySettings';

// 兜底实现：Metro 在 web 上选 .web.ts。原生应用和 node 测试不在桌面 App 里，没有「打开系统设置」。
export const platformPrivacySettings: PrivacySettingsOpener | undefined = undefined;
