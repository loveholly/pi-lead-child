// @vitest-environment happy-dom
// 设置 → 诊断（docs/telemetry-design.md 第 8.2 节）：本机遥测的开关、三个采样率、四个慢阈值、两个保留值和磁盘占用。
// 改了马上保存（操作层的 telemetry_settings.set），只写改的那个字段；保存以后重读 summary；没保存成功时写原因。
// 旧 daemon 没有这个操作时只写一行。客户端方法是假的。
import { DEFAULT_TELEMETRY_SETTINGS, mergeTelemetrySettings, type SetTelemetrySettingsRequest, type TelemetrySummaryDto } from '@pi-lead-child/protocol';
import { act, fireEvent, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { renderWithRuntime } from '../../../test/connections';
import { createCompanionStateRuntime, type CompanionRuntimeDependencies } from '../../state/runtime';
import { DiagnosticsSection } from './DiagnosticsSection';

vi.mock('expo-crypto', () => ({ getRandomBytesAsync: vi.fn(), digest: vi.fn(), CryptoDigestAlgorithm: {} }));
vi.mock('expo-router', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/settings/diagnostics', Slot: () => null, Stack: () => null }));

function diagnosticsRuntime(options: { fail?: string; unknown?: boolean; settings?: TelemetrySummaryDto['settings'] } = {}) {
  let summary: TelemetrySummaryDto = {
    settings: options.settings ?? DEFAULT_TELEMETRY_SETTINGS,
    usage: { totalBytes: 3 * 1024 * 1024, files: 2, days: 2, oldestDay: '2026-12-10', writeFailures: 0, openTraces: 0 },
  };
  const fake = {
    performUiAction: vi.fn(async (type: string, id: string, action: string, request: { input: SetTelemetrySettingsRequest }) => {
      if (options.unknown) throw Object.assign(new Error('not found'), { code: 'not_found' });
      if (action === 'summary') return { target: { type, id }, action, result: summary };
      if (options.fail) throw new Error(options.fail);
      summary = { ...summary, settings: mergeTelemetrySettings(summary.settings, request.input) };
      return { target: { type, id }, action, result: { changed: true } };
    }),
  };
  const runtime = createCompanionStateRuntime({
    client: fake as unknown as CompanionRuntimeDependencies['client'],
    credentials: {} as CompanionRuntimeDependencies['credentials'],
    scheduler: { schedule: () => 0, cancel: () => {}, now: () => 0 },
  });
  (runtime as unknown as { scopes: Set<string> }).scopes = new Set(['chat', 'tickets:view', 'tickets:create']);
  runtime.control.setState({ phase: 'ready', connectionState: 'connected' });
  return { runtime, client: fake };
}

const pressed = (testID: string) => screen.getByTestId(testID).getAttribute('aria-pressed') ?? screen.getByTestId(testID).getAttribute('aria-selected');

describe('the diagnostics settings', () => {
  it('shows the saved switch, rates, thresholds, retention and what is on disk', async () => {
    const { runtime } = diagnosticsRuntime();
    await act(async () => { renderWithRuntime(<DiagnosticsSection />, runtime); });
    expect(await screen.findByTestId('diagnostics-section')).toBeTruthy();
    expect(pressed('diagnostics-enabled-on')).toBe('true');
    expect(pressed('diagnostics-rate-leadTurn-10')).toBe('true');
    expect(pressed('diagnostics-rate-executorRun-10')).toBe('true');
    expect(pressed('diagnostics-slow-modelCall-60000')).toBe('true');
    expect(pressed('diagnostics-slow-run-1800000')).toBe('true');
    expect(pressed('diagnostics-days-14')).toBe('true');
    expect(pressed('diagnostics-size-500')).toBe('true');
    expect(screen.getByTestId('diagnostics-usage-text').textContent).toBe('3.0 MB in 2 files, 2 days');
  });

  it('saves only the field you change through the operation, then reads the settings again', async () => {
    const { runtime, client } = diagnosticsRuntime();
    await act(async () => { renderWithRuntime(<DiagnosticsSection />, runtime); });
    await screen.findByTestId('diagnostics-section');
    await act(async () => { fireEvent.click(screen.getByTestId('diagnostics-rate-reviewerRun-100')); });
    expect(client.performUiAction).toHaveBeenCalledWith('telemetry_settings', 'lead', 'set', { input: { sampleRate: { reviewerRun: 100 } } });
    expect(client.performUiAction).toHaveBeenLastCalledWith('telemetry_settings', 'lead', 'summary', { input: {} });
    expect(pressed('diagnostics-rate-reviewerRun-100')).toBe('true');

    await act(async () => { fireEvent.click(screen.getByTestId('diagnostics-days-30')); });
    expect(client.performUiAction).toHaveBeenCalledWith('telemetry_settings', 'lead', 'set', { input: { retention: { days: 30 } } });
    await act(async () => { fireEvent.click(screen.getByTestId('diagnostics-enabled-off')); });
    expect(client.performUiAction).toHaveBeenCalledWith('telemetry_settings', 'lead', 'set', { input: { enabled: false } });
  });

  it('says what the value is when it is not one of the steps', async () => {
    const { runtime } = diagnosticsRuntime({ settings: { ...DEFAULT_TELEMETRY_SETTINGS, sampleRate: { leadTurn: 30, executorRun: 10, reviewerRun: 10 } } });
    await act(async () => { renderWithRuntime(<DiagnosticsSection />, runtime); });
    expect((await screen.findByTestId('diagnostics-rate-leadTurn')).textContent).toContain('Now: 30%.');
  });

  it('writes why a change was not saved', async () => {
    const { runtime } = diagnosticsRuntime({ fail: 'the daemon refused it' });
    await act(async () => { renderWithRuntime(<DiagnosticsSection />, runtime); });
    await screen.findByTestId('diagnostics-section');
    await act(async () => { fireEvent.click(screen.getByTestId('diagnostics-size-100')); });
    expect(screen.getByTestId('diagnostics-error').textContent).toContain('Not saved');
    expect(pressed('diagnostics-size-500')).toBe('true');
  });

  it('says the daemon is too old when it does not know the operation', async () => {
    const { runtime } = diagnosticsRuntime({ unknown: true });
    await act(async () => { renderWithRuntime(<DiagnosticsSection />, runtime); });
    expect((await screen.findByTestId('diagnostics-unsupported')).textContent).toContain('too old');
  });
});
