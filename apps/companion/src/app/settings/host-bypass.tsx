import { HostBypassSection } from '@/features/settings/HostBypassSection';
import { HostPermissionsSection } from '@/features/settings/HostPermissionsSection';
import { settingsMessages } from '@/features/settings/settings.messages';
import { SettingsPage } from '@/features/settings/SettingsPage';
import { useMessages } from '@/i18n';

// 设置 → 免沙箱（工单 #246）：「用户本人发话时免沙箱」的开关。下面是「这台 Mac 的权限」（工单 #541）：
// 免沙箱的命令也过不了 macOS 的隐私保护，两件事放在一页。
export default function HostBypassRoute() {
  const m = useMessages(settingsMessages);
  return (
    <SettingsPage title={m.items['host-bypass']}>
      <HostBypassSection />
      <HostPermissionsSection />
    </SettingsPage>
  );
}
