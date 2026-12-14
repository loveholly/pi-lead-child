import { DiagnosticsSection } from '@/features/settings/DiagnosticsSection';
import { settingsMessages } from '@/features/settings/settings.messages';
import { SettingsPage } from '@/features/settings/SettingsPage';
import { useMessages } from '@/i18n';

// 设置 → 诊断（docs/telemetry-design.md 第 8.2 节）：本机遥测的开关、采样率、慢阈值、保留和占用。
export default function DiagnosticsRoute() {
  const m = useMessages(settingsMessages);
  return (
    <SettingsPage title={m.items.diagnostics}>
      <DiagnosticsSection />
    </SettingsPage>
  );
}
