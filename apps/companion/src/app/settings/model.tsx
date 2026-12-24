import { Button } from '@pi-lead-child/components';
import { HostContext } from '@/state/CompanionStateProvider';
import { sshMessages } from '@/features/settings/ssh.messages';
import { desktopGateway } from '@/features/settings/WorkerSettings';
import { DesktopWorkerModels } from '@/features/settings/DesktopWorkerModels';
import { useEffect, useContext, useCallback, useState } from 'react';

import { AddModelPanel } from '@/features/settings/AddModelPanel';
import { BackgroundSection } from '@/features/settings/BackgroundSection';
import { modelDescription } from '@/features/settings/memoryModel';
import { modelMessages } from '@/features/settings/model.messages';
import { ModelSection } from '@/features/settings/ModelSection';
import { settingsMessages } from '@/features/settings/settings.messages';
import { SettingsPage } from '@/features/settings/SettingsPage';
import { useLocale, useMessages } from '@/i18n';
import { useLeadName, useModelSettings } from '@/state/hooks';

// 设置 → 模型。页面头上是「添加模型」（方案 C，2026-11-16）：桌面上从右边的抽屉打开，手机上是悬浮底部面板。
// 「现在的分工」下面是「后台工作」卡（2026-11-20，主题 11.25）。
export default function ModelRoute() {
  const m = useMessages(settingsMessages);
  const hosts=useContext(HostContext)?.profiles;
  const ssh=useMessages(sshMessages);
  const [target,setTarget]=useState<string|null>(null);
  useEffect(()=>{void desktopGateway()?.target?.().then(setTarget).catch(()=>{});},[]);
  const gateway=hosts?.hosts.find(h=>h.id===hosts.active)?.endpoint ?? target ?? (desktopGateway()?ssh.macName:ssh.here);
  const leadName = useLeadName();
  const locale = useLocale();
  const { modelSettings } = useModelSettings();
  const [adding, setAdding] = useState(false);
  const close = useCallback(() => setAdding(false), []);
  return (
    <SettingsPage
      title={m.items.model}
      description={hosts?.hosts.length || hosts?.active || (typeof window!=='undefined' && !!(window as {bytezardLead?:unknown}).bytezardLead)
        ? ssh.gateway+' · '+gateway+'\n'+ssh.ownership : modelDescription(leadName, locale)}
      action={(
        <Button testID="model-add-open" label={modelMessages(locale).addModel} icon="plus" variant="outline" tone="neutral" size="sm"
          disabled={!modelSettings} onPress={() => setAdding(true)} />
      )}
    >
      {target&&!hosts?.active?<DesktopWorkerModels/>:null}
      <ModelSection background={<BackgroundSection />} />
      <AddModelPanel open={adding} onClose={close} />
    </SettingsPage>
  );
}
