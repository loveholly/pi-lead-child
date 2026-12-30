// @ts-ignore Vitest executes this source-boundary test in Node.
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

function source(relativePath: string): string {
  return readFileSync(new URL(relativePath, import.meta.url), 'utf8');
}

// 这些界面用哪个组件库，由 src/uiBoundary.test.ts 统一检查。这里只检查它们的接线。
describe('shared Companion surfaces', () => {
  it('wires the pairing surfaces to the runtime and the camera', () => {
    const pair = source('../app/pair.tsx');
    const paired = source('../features/settings/PairedDeviceStatus.tsx');
    const scanner = source('./PairingScanner.tsx');

    expect.soft(pair).toContain('<TextField');
    const pairing = source('../features/settings/gatewayPairing.ts');
    const device = source('../app/settings/device.tsx');
    expect.soft(pair).toContain('inspectGateway({ endpoint, code }, signal)');
    expect.soft(pair).toContain('const uri = value.trim()');
    expect.soft(pair).toContain("uri.startsWith('plc-pair://device?')");
    expect.soft(pair).toContain('inspectGateway({ uri }, signal)');
    expect(pair.indexOf('setDevice(uri)')).toBeGreaterThan(0);
    expect(pair.indexOf('setDevice(uri)')).toBeLessThan(pair.indexOf('inspectGateway({ uri }, signal)'));
    expect.soft(pair).toContain('<GatewayAccess');
    expect.soft(pair).toContain('offer.grant(selection, signal)');
    expect.soft(pairing).toContain('capabilities === null ? undefined : selection');
    expect.soft(pairing).toContain('client.pair(input.endpoint, input.code, abort, requested)');
    expect.soft(pairing).toContain('client.pairSocket(input.uri, abort, requested)');
    const deviceSection = source('../features/settings/DeviceSection.tsx');
    expect.soft(device).toContain('<DeviceSection');
    expect.soft(deviceSection).toContain('<PairedDeviceStatus');
    expect.soft(device).toContain('<SavedGateway');
    expect.soft(paired).toContain('runtime.forget()');
    expect.soft(pair).toContain('<PairingScanner');
    expect.soft(pair).toContain('router.back()');
    expect.soft(pair).toContain('onPress={submitting ? undefined : () => setScannerOpen(true)}');

    expect.soft(scanner).toContain('useCameraPermissions()');
    expect.soft(scanner).toContain('requestPermission()');
    expect.soft(scanner).toContain('<CameraView');
    expect.soft(scanner).toContain('onScanned(result.data)');
  });

  it('wires the shared identity and the standalone ticket page to navigation', () => {
    const identity = source('./LeadIdentity.tsx');
    const detail = source('../app/ticket/[id].tsx');

    // 已经配对时打开设置的「本设备」，还没配对时打开配对页（leadIdentityRouting.test.tsx 按两种状态渲染）。
    expect.soft(identity).toContain("isDevicePaired(phase) ? '/settings/device' : '/pair'");
    expect.soft(identity).toContain('router.push(target as Href)');
    // 名字来自设置里的名字（缺省是 DEFAULT_LEAD_NAME），不写死。头像换成了 Lead 的形象（方案 C，主题 F-7），状态和左栏头部同一份（leadFairy），
    // 来源由 useLeadAvatarSource 决定（FairyEye 只在隐藏开关开着时出现）。
    expect.soft(identity).toContain('useLeadName()');
    expect.soft(identity).toContain('<LeadAvatar');
    expect.soft(identity).toContain('useLeadAvatarSource(fairy)');
    expect.soft(identity).not.toContain('<FairyEye');
    expect.soft(identity).toContain('leadFairy(presence');
    expect.soft(identity).not.toContain('Juniper');
    expect.soft(identity).toContain('lead-status-dot');
    expect.soft(identity).not.toContain('控制面 · 已连接');

    expect.soft(detail).toContain('router.back()');
    expect.soft(detail).toContain("pathname: '/ticket/[id]'");
  });

  // 2026-11-14 方案 F（画板 FTickets、FProjects、FAgenda）：三页都是二级页面的骨架（左上角返回、标题居中、底部输入框），
  // 工单按「等你 / 在执行 / 最近结束」分组，项目一张卡一个，日程有一周的日期条。
  it('builds the ticket, project and agenda pages on the shared secondary page', () => {
    const tickets = source('../app/(tabs)/tickets.tsx');
    const projects = source('../app/(tabs)/projects.tsx');
    const agenda = source('../app/(tabs)/agenda.tsx');

    expect.soft(tickets).toContain('<TicketGroups items={items} onSelect=');
    expect.soft(projects).toContain("overviews={phase === 'ready' ? overviews ?? [] : []}");
    expect.soft(agenda).toContain("timeline={phase === 'ready' ? timeline : null}");
    for (const screen of [tickets, projects, agenda]) {
      expect.soft(screen).toContain('<SecondaryScreen');
      expect.soft(screen).toContain('composerPlaceholder=');
    }
  });
});
