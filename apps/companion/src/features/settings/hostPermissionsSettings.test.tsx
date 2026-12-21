// @vitest-environment happy-dom
// 设置 → 免沙箱的「这台电脑的权限」卡（工单 #541）。macOS 的「本地网络」「其他 App 的数据」两项保护拦住后台服务时，
// 卡上写出是哪一项被拦、拦住了什么、去系统设置的哪里打开；桌面 App 里多一个「打开系统设置」。旧 daemon 没有这条路由时只写一行。
// 客户端方法是假的。
import { ControlPlaneClientError } from '@pi-lead-child/client';
import type { HostPermissionsDto } from '@pi-lead-child/protocol';
import { act, fireEvent, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { renderWithRuntime } from '../../../test/connections';
import { createCompanionStateRuntime, type CompanionRuntimeDependencies } from '../../state/runtime';
import { HostPermissionsSection } from './HostPermissionsSection';

vi.mock('expo-crypto', () => ({ getRandomBytesAsync: vi.fn(), digest: vi.fn(), CryptoDigestAlgorithm: {} }));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/settings/host-bypass', Slot: () => null, Stack: () => null }));

const DENIED: HostPermissionsDto = {
  platform: 'darwin',
  checkedAt: '2026-11-25T09:00:00.000Z',
  program: 'Bytezard Lead',
  checks: [
    { id: 'local_network', state: 'denied', evidence: 'connect 192.168.1.1:53 → EHOSTUNREACH', blocked: [] },
    { id: 'app_data', state: 'denied', evidence: 'EPERM on 1 folder(s)', blocked: ['Google/Chrome'] },
  ],
};

function permissionsRuntime(read: () => Promise<HostPermissionsDto>) {
  const fake = { getHostPermissions: vi.fn((_refresh?: boolean) => read()) };
  const runtime = createCompanionStateRuntime({
    client: fake as unknown as CompanionRuntimeDependencies['client'],
    credentials: {} as CompanionRuntimeDependencies['credentials'],
    scheduler: { schedule: () => 0, cancel: () => {}, now: () => 0 },
  });
  runtime.control.setState({ phase: 'ready', connectionState: 'connected' });
  return { runtime, client: fake };
}

describe('Permissions on this computer', () => {
  it('names the blocked permission, what it stops, and where to turn it on', async () => {
    const { runtime, client } = permissionsRuntime(async () => DENIED);
    const opener = vi.fn(async () => true);
    await act(async () => { renderWithRuntime(<HostPermissionsSection opener={opener} />, runtime); });

    expect(screen.getByTestId('host-permission-local_network-state').textContent).toBe('Blocked');
    const fix = screen.getByTestId('host-permission-local_network-fix').textContent ?? '';
    expect(fix).toContain('On this Mac, open System Settings → Privacy & Security → Local Network and turn on "Bytezard Lead".');
    // 打开以后要重启后台服务；旧版本留下的 lead-agent 条目可以删（工单 #541）。
    expect(fix).toContain('restart the background service');
    expect(fix).toContain('"lead-agent"');
    expect(fix).not.toMatch(/\bLead to restart/);
    expect(screen.getByTestId('host-permission-app_data').textContent).toContain('Google/Chrome');
    expect(screen.getByTestId('host-permission-app_data-fix').textContent).toContain('Full Disk Access');

    await act(async () => { fireEvent.click(screen.getByTestId('host-permission-local_network-open')); });
    expect(opener).toHaveBeenCalledWith('local_network');

    await act(async () => { fireEvent.click(screen.getByTestId('host-permissions-recheck')); });
    expect(client.getHostPermissions.mock.calls.map((call: unknown[]) => call[0])).toEqual([false, true]);
  });

  it('shows no open button outside the desktop App, and no fix text when allowed', async () => {
    const { runtime } = permissionsRuntime(async () => ({
      ...DENIED,
      checks: [DENIED.checks[0]!, { id: 'app_data', state: 'granted', evidence: 'listed 40 folder(s)', blocked: [] }],
    }));
    await act(async () => { renderWithRuntime(<HostPermissionsSection opener={undefined} />, runtime); });
    expect(screen.getByTestId('host-permission-local_network-fix')).toBeTruthy();
    expect(screen.queryByTestId('host-permission-local_network-open')).toBeNull();
    expect(screen.getByTestId('host-permission-app_data-state').textContent).toBe('Allowed');
    expect(screen.queryByTestId('host-permission-app_data-fix')).toBeNull();
  });

  // 工单 #815：Linux 上标题不写 Mac，也不提 macOS 的系统设置，只写一行为什么没有要查的。
  it('on a background service that does not run on macOS, names this computer and mentions no Mac or System Settings', async () => {
    const { runtime } = permissionsRuntime(async () => ({
      ...DENIED,
      platform: 'linux',
      checks: DENIED.checks.map((check) => ({ ...check, state: 'unknown' as const, evidence: 'not macOS', blocked: [] })),
    }));
    await act(async () => { renderWithRuntime(<HostPermissionsSection opener={undefined} />, runtime); });
    const card = screen.getByTestId('host-permissions-section').textContent ?? '';
    expect(card).toContain('Permissions on this computer');
    expect(card).not.toMatch(/\bMac\b/);
    expect(card).not.toContain('System Settings');
    expect(screen.getByTestId('host-permissions-not-mac').textContent).toContain('does not run on macOS');
    expect(screen.getByTestId('host-permissions-footnote').textContent).toBe('Checked at 11-25 ' + localHourMinute(DENIED.checkedAt) + '.');
    expect(screen.queryByTestId('host-permission-local_network')).toBeNull();
  });

  it('says the background service is too old when the route is missing', async () => {
    const { runtime } = permissionsRuntime(async () => { throw new ControlPlaneClientError('not found', 'not_found', 404); });
    await act(async () => { renderWithRuntime(<HostPermissionsSection opener={undefined} />, runtime); });
    expect(screen.getByTestId('host-permissions-unsupported').textContent).toContain('too old');
  });
});

function localHourMinute(iso: string): string {
  const date = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
