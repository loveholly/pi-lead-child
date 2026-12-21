import { Button, Card, Column, Dot, Row, Text } from '@pi-lead-child/components';
import type { HostPermissionCheckDto, HostPermissionsDto } from '@pi-lead-child/protocol';
import { useCallback, useEffect, useState } from 'react';

import { platformPrivacySettings } from '@/data/platformPrivacySettings';
import { useLocale } from '@/i18n';
import { useCompanionRuntime } from '@/state/CompanionStateProvider';
import { useLeadName } from '@/state/hooks';
import type { PrivacySettingsOpener } from '@/state/privacySettings';

import { hostPermissionsMessages } from './hostPermissions.messages';
import { memoryErrorText } from './memoryModel';

// 设置 → 免沙箱的「这台电脑的权限」卡（工单 #541，主题 11.28）。
// macOS 的「本地网络」「其他 App 的数据」两项保护拦住后台服务时，命令只报 No route to host、Operation not permitted。
// 这张卡写出是哪一项被拦、拦住了什么、去系统设置的哪里打开。由系统画（P8.1），只读：打开权限只能在系统设置里做。
// - 每项一行：状态点、名字、状态词（主题 11.25 的写法）。允许是「完成」类（C-13），被拦要你处理，是「等你」类（C-11），
//   说不准是「已结束」类的灰色（C-14）。状态有文字，不只靠颜色（P13.3）。
// - 被拦时下面两行写拦住了什么、去哪里打开；在桌面 App 里多一个「打开系统设置」（次要按钮，P5.1）。
// - 打开时读一次（GET /v1/host/permissions，daemon 缓存 5 分钟），「重新检查」让 daemon 重新试。不轮询。
// - 旧 daemon 没有这条路由（404）时只写一行「后台服务太旧」。
// - 后台服务不在 macOS 上（permissions.platform，工单 #815）：标题照常，下面只有一行 notMac，不提 macOS 的系统设置。
type Load =
  | { state: 'loading' }
  | { state: 'unsupported' }
  | { state: 'error'; reason: unknown }
  | { state: 'ready'; permissions: HostPermissionsDto };

export function HostPermissionsSection({ opener = platformPrivacySettings }: { opener?: PrivacySettingsOpener | undefined }) {
  const runtime = useCompanionRuntime();
  const locale = useLocale();
  const m = hostPermissionsMessages(locale);
  const [load, setLoad] = useState<Load>({ state: 'loading' });
  const [checking, setChecking] = useState(false);

  const read = useCallback(async (refresh: boolean) => {
    try {
      setLoad({ state: 'ready', permissions: await runtime.getHostPermissions(refresh) });
    } catch (reason) {
      const status = (reason as { status?: unknown } | null)?.status;
      setLoad(status === 404 ? { state: 'unsupported' } : { state: 'error', reason });
    }
  }, [runtime]);

  useEffect(() => {
    void read(false);
  }, [read]);

  if (load.state === 'unsupported') {
    return <Text testID="host-permissions-unsupported" size="note" tone="muted">{m.unsupported}</Text>;
  }
  if (load.state !== 'ready') {
    return (
      <Text testID="host-permissions-loading" size="note" tone={load.state === 'error' ? 'danger-dark' : 'muted'}>
        {load.state === 'error' ? m.loadFailed(memoryErrorText(load.reason, locale)) : m.loading}
      </Text>
    );
  }
  const recheck = () => {
    if (checking) return;
    setChecking(true);
    void read(true).finally(() => setChecking(false));
  };
  return <PermissionsCard permissions={load.permissions} opener={opener} checking={checking} onRecheck={recheck} />;
}

function PermissionsCard({ permissions, opener, checking, onRecheck }: {
  permissions: HostPermissionsDto;
  opener: PrivacySettingsOpener | undefined;
  checking: boolean;
  onRecheck: () => void;
}) {
  const leadName = useLeadName();
  const locale = useLocale();
  const m = hostPermissionsMessages(locale);
  const mac = permissions.platform === 'darwin';
  return (
    <Card testID="host-permissions-section" rounded="xl" p="page-card" gap="form-field">
      <Column gap="text-stack">
        <Text size="card-title" weight="extrabold">{m.title}</Text>
        {mac ? <Text size="note" tone="muted">{m.intro(leadName)}</Text> : null}
      </Column>
      {mac
        ? permissions.checks.map((check) => (
          <PermissionRow key={check.id} check={check} program={permissions.program} opener={opener} />
        ))
        : <Text testID="host-permissions-not-mac" size="note" tone="muted">{m.notMac}</Text>}
      <Row items="center" gap="inline-item">
        <Text testID="host-permissions-footnote" flex={1} minW={0} size="meta" tone="muted">
          {checking ? m.checking : (mac ? m.footnote : m.footnoteNotMac)(shortTime(permissions.checkedAt))}
        </Text>
        <Button testID="host-permissions-recheck" label={m.recheck} variant="ghost" tone="neutral" size="sm" disabled={checking} onPress={onRecheck} />
      </Row>
    </Card>
  );
}

function PermissionRow({ check, program, opener }: { check: HostPermissionCheckDto; program: string; opener: PrivacySettingsOpener | undefined }) {
  const leadName = useLeadName();
  const locale = useLocale();
  const m = hostPermissionsMessages(locale);
  const dot = check.state === 'granted' ? 'success' : check.state === 'denied' ? 'warning' : 'text-faint';
  const tone = check.state === 'granted' ? 'success-dark' : check.state === 'denied' ? 'warning-dark' : 'secondary';
  const effect = check.id === 'local_network' ? m.effect.local_network : m.effect.app_data(check.blocked.join(', '));
  const fix = check.id === 'local_network' ? m.fix.local_network(program, leadName) : m.fix.app_data(program);
  return (
    <Column testID={`host-permission-${check.id}`} gap="text-stack">
      <Row items="center" gap="icon-label">
        <Dot color={dot} size={7} />
        <Text flex={1} minW={0} size="body" weight="semibold" numberOfLines={1}>{m.names[check.id]}</Text>
        <Text testID={`host-permission-${check.id}-state`} size="label" weight="semibold" tone={tone}>{m.states[check.state]}</Text>
      </Row>
      {check.state === 'denied' ? (
        <>
          <Text size="note" tone="secondary">{effect}</Text>
          <Text testID={`host-permission-${check.id}-fix`} size="note" tone="secondary">{fix}</Text>
          {opener ? (
            <Row>
              <Button testID={`host-permission-${check.id}-open`} label={m.openSettings} icon="arrow-up-right" variant="outline" tone="neutral" size="sm"
                onPress={() => { void opener(check.id); }} />
            </Row>
          ) : null}
        </>
      ) : null}
      {check.state === 'unknown' ? <Text size="meta" tone="muted">{m.unknown(check.evidence)}</Text> : null}
    </Column>
  );
}

function shortTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
