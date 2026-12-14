import { Card, Column, SegmentedControl, Text } from '@pi-lead-child/components';
import type { SetTelemetrySettingsRequest, TelemetrySettingsDto, TelemetrySummaryDto } from '@pi-lead-child/protocol';
import { useCallback, useEffect, useState, type ReactNode } from 'react';

import { useLocale } from '@/i18n';
import { useCompanionRuntime } from '@/state/CompanionStateProvider';
import { useLeadName } from '@/state/hooks';

import { diagnosticsMessages, type TelemetryRateKey, type TelemetrySlowKey } from './diagnostics.messages';
import { memoryErrorText } from './memoryModel';

// 设置 → 诊断（docs/telemetry-design.md 第 8.2 节）：本机遥测的设置，和 Lead 的 telemetry_settings.set 是同一个操作。
// 写法照「分身 shadow」（主题 11.24、11.19 表单）：一张卡一组，每个字段一行分段选择，改了马上保存，只写改的那个字段。
// 保存期间写「正在保存…」，控件不接受点击；没保存成功时写原因，控件退回保存着的值。不在档位上的值（Lead 或命令改的）
// 写在说明里。打开时读一次 telemetry_settings.summary（设置和磁盘占用），每次保存以后再读一次。不轮询。
// 旧 daemon 没有这个操作（not_found）时只写一行「daemon 太旧」。
const RATE_STEPS = [0, 10, 25, 50, 100] as const;
const RATE_KEYS: readonly TelemetryRateKey[] = ['leadTurn', 'executorRun', 'reviewerRun'];
const SLOW_STEPS: Record<TelemetrySlowKey, readonly number[]> = {
  modelCall: [30_000, 60_000, 120_000, 300_000],
  toolCall: [60_000, 120_000, 300_000, 600_000],
  leadTurn: [60_000, 120_000, 300_000, 600_000],
  run: [900_000, 1_800_000, 3_600_000, 7_200_000],
};
const SLOW_KEYS: readonly TelemetrySlowKey[] = ['modelCall', 'toolCall', 'leadTurn', 'run'];
const DAY_STEPS = [7, 14, 30, 90] as const;
const MB_STEPS = [100, 500, 1000, 5000] as const;

type Load =
  | { state: 'loading' }
  | { state: 'unsupported' }
  | { state: 'error'; reason: unknown }
  | { state: 'ready'; summary: TelemetrySummaryDto };

export function DiagnosticsSection() {
  const runtime = useCompanionRuntime();
  const locale = useLocale();
  const m = diagnosticsMessages(locale);
  const [load, setLoad] = useState<Load>({ state: 'loading' });

  const reload = useCallback(async () => {
    try {
      const summary = telemetrySummary(await runtime.readTelemetrySummary());
      setLoad(summary ? { state: 'ready', summary } : { state: 'error', reason: null });
    } catch (reason) {
      setLoad(isUnknownOperation(reason) ? { state: 'unsupported' } : { state: 'error', reason });
    }
  }, [runtime]);

  useEffect(() => {
    void reload();
  }, [reload]);

  if (load.state === 'unsupported') return <Text testID="diagnostics-unsupported" size="note" tone="muted">{m.unsupported}</Text>;
  if (load.state !== 'ready') {
    return (
      <Text testID="diagnostics-loading" size="note" tone={load.state === 'error' ? 'danger-dark' : 'muted'}>
        {load.state === 'error' ? m.loadFailed(memoryErrorText(load.reason, locale)) : m.loading}
      </Text>
    );
  }
  return <DiagnosticsForm summary={load.summary} reload={reload} />;
}

function DiagnosticsForm({ summary, reload }: { summary: TelemetrySummaryDto; reload: () => Promise<void> }) {
  const runtime = useCompanionRuntime();
  const leadName = useLeadName();
  const locale = useLocale();
  const m = diagnosticsMessages(locale);
  const saved = summary.settings;
  const [pending, setPending] = useState<SetTelemetrySettingsRequest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const shown: TelemetrySettingsDto = {
    enabled: pending?.enabled ?? saved.enabled,
    sampleRate: { ...saved.sampleRate, ...pending?.sampleRate },
    slowMs: { ...saved.slowMs, ...pending?.slowMs },
    retention: { ...saved.retention, ...pending?.retention },
  };

  const save = (change: SetTelemetrySettingsRequest) => {
    if (pending !== null) return;
    setPending(change);
    setError(null);
    runtime.setTelemetrySettings(change)
      .then(() => reload())
      .catch((reason: unknown) => setError(m.failed(memoryErrorText(reason, locale))))
      .finally(() => setPending(null));
  };
  const busy = pending !== null;
  const slowText = (key: TelemetrySlowKey, ms: number) => (key === 'run' ? m.minutesValue(ms) : m.secondsValue(ms));
  const slowLabel = (key: TelemetrySlowKey) => {
    const label = m.slowLabels[key];
    return typeof label === 'function' ? label(leadName) : label;
  };
  const usage = summary.usage;

  return (
    <Column gap="page-section">
      <Card testID="diagnostics-section" rounded="xl" p="page-card" gap="form-field">
        <Text size="card-title" weight="extrabold">{m.title}</Text>
        <Text size="note" tone="muted">{m.intro(leadName)}</Text>
        <Field testID="diagnostics-enabled" label={m.switchLabel} note={m.switchNote}>
          <SegmentedControl
            testID="diagnostics-enabled-input"
            size="sm"
            options={[{ value: 'on', label: m.on }, { value: 'off', label: m.off }]}
            value={shown.enabled ? 'on' : 'off'}
            optionTestID={(value) => `diagnostics-enabled-${value}`}
            onChange={(value) => {
              const enabled = value === 'on';
              if (enabled !== saved.enabled) save({ enabled });
            }}
          />
        </Field>
        <Field testID="diagnostics-usage" label={m.usageLabel}>
          <Text testID="diagnostics-usage-text" size="body">{m.usage((usage.totalBytes / 1024 / 1024).toFixed(1), usage.files, usage.days)}</Text>
          {usage.writeFailures > 0 ? <Text size="note" tone="danger-dark">{m.writeFailures(usage.writeFailures)}</Text> : null}
        </Field>
      </Card>
      <Card testID="diagnostics-sampling" rounded="xl" p="page-card" gap="form-field">
        <Text size="card-title" weight="extrabold">{m.samplingTitle}</Text>
        <Text size="note" tone="muted">{m.samplingIntro}</Text>
        {RATE_KEYS.map((key) => (
          <Field key={key} testID={`diagnostics-rate-${key}`} label={m.rateLabels[key](leadName)} note={withOther(m.rateNote, RATE_STEPS, shown.sampleRate[key], m.percent, m.otherValue)}>
            <SegmentedControl
              testID={`diagnostics-rate-${key}-input`}
              size="sm"
              options={RATE_STEPS.map((step) => ({ value: String(step), label: m.percent(step) }))}
              value={String(shown.sampleRate[key])}
              optionTestID={(value) => `diagnostics-rate-${key}-${value}`}
              onChange={(value) => {
                const rate = Number(value);
                if (rate !== saved.sampleRate[key]) save({ sampleRate: { [key]: rate } });
              }}
            />
          </Field>
        ))}
      </Card>
      <Card testID="diagnostics-slow" rounded="xl" p="page-card" gap="form-field">
        <Text size="card-title" weight="extrabold">{m.slowTitle}</Text>
        {SLOW_KEYS.map((key) => (
          <Field key={key} testID={`diagnostics-slow-${key}`} label={slowLabel(key)}
            note={withOther('', SLOW_STEPS[key], shown.slowMs[key], (ms) => slowText(key, ms), m.otherValue)}>
            <SegmentedControl
              testID={`diagnostics-slow-${key}-input`}
              size="sm"
              options={SLOW_STEPS[key].map((step) => ({ value: String(step), label: slowText(key, step) }))}
              value={String(shown.slowMs[key])}
              optionTestID={(value) => `diagnostics-slow-${key}-${value}`}
              onChange={(value) => {
                const ms = Number(value);
                if (ms !== saved.slowMs[key]) save({ slowMs: { [key]: ms } });
              }}
            />
          </Field>
        ))}
      </Card>
      <Card testID="diagnostics-retention" rounded="xl" p="page-card" gap="form-field">
        <Text size="card-title" weight="extrabold">{m.retentionTitle}</Text>
        <Text size="note" tone="muted">{m.retentionNote}</Text>
        <Field testID="diagnostics-days" label={m.daysLabel} note={withOther('', DAY_STEPS, shown.retention.days, m.daysValue, m.otherValue)}>
          <SegmentedControl
            testID="diagnostics-days-input"
            size="sm"
            options={DAY_STEPS.map((step) => ({ value: String(step), label: m.daysValue(step) }))}
            value={String(shown.retention.days)}
            optionTestID={(value) => `diagnostics-days-${value}`}
            onChange={(value) => {
              const days = Number(value);
              if (days !== saved.retention.days) save({ retention: { days } });
            }}
          />
        </Field>
        <Field testID="diagnostics-size" label={m.sizeLabel} note={withOther('', MB_STEPS, shown.retention.maxTotalMb, m.sizeValue, m.otherValue)}>
          <SegmentedControl
            testID="diagnostics-size-input"
            size="sm"
            options={MB_STEPS.map((step) => ({ value: String(step), label: m.sizeValue(step) }))}
            value={String(shown.retention.maxTotalMb)}
            optionTestID={(value) => `diagnostics-size-${value}`}
            onChange={(value) => {
              const maxTotalMb = Number(value);
              if (maxTotalMb !== saved.retention.maxTotalMb) save({ retention: { maxTotalMb } });
            }}
          />
        </Field>
        {error ? <Text testID="diagnostics-error" size="note" tone="danger-dark">{error}</Text> : null}
        <Text testID="diagnostics-footnote" size="meta" tone="muted">{busy ? m.saving : m.footnote(leadName)}</Text>
      </Card>
    </Column>
  );
}

// 说明一行：值不在档位上时（Lead 或命令改的）在后面写出现在的值。
function withOther(note: string, steps: readonly number[], value: number, format: (value: number) => string, other: (text: string) => string): string {
  if (steps.includes(value)) return note;
  return [note, other(format(value))].filter(Boolean).join(' ');
}

// 表单字段的写法（主题 11.19 表单）：标签、控件、说明。
function Field({ testID, label, note, children }: { testID: string; label: string; note?: string; children: ReactNode }) {
  return (
    <Column testID={testID} gap="field">
      <Text size="label" weight="bold" tone="secondary">{label}</Text>
      {children}
      {note ? <Text size="note" tone="muted">{note}</Text> : null}
    </Column>
  );
}

// 旧 daemon 不认识 telemetry_settings 这个目标：操作层回 not_found。
function isUnknownOperation(reason: unknown): boolean {
  const code = reason !== null && typeof reason === 'object' ? (reason as { code?: unknown }).code : undefined;
  return code === 'not_found';
}

// summary 的结果：只检查页面要用的字段。
function telemetrySummary(value: unknown): TelemetrySummaryDto | null {
  if (value === null || typeof value !== 'object') return null;
  const summary = value as Partial<TelemetrySummaryDto>;
  const settings = summary.settings;
  const usage = summary.usage;
  if (!settings || typeof settings.enabled !== 'boolean' || !settings.sampleRate || !settings.slowMs || !settings.retention) return null;
  if (!usage || typeof usage.totalBytes !== 'number') return null;
  return { settings, usage };
}
