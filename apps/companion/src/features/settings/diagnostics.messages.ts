// 设置 → 诊断的文案（docs/telemetry-design.md 第 8.2 节）。
import { defineMessages } from '@/i18n';

export type TelemetryRateKey = 'leadTurn' | 'executorRun' | 'reviewerRun';
export type TelemetrySlowKey = 'modelCall' | 'toolCall' | 'leadTurn' | 'run';

const seconds = (ms: number) => ms / 1000;
const minutes = (ms: number) => ms / 60_000;

export const diagnosticsMessages = defineMessages({
  en: {
    title: 'Local telemetry',
    intro: (leadName: string) =>
      `This computer records how long model calls and tool calls take, and how many tokens they use, for ${leadName}'s turns and for runs.`
      + ' The data stays in the data directory. It records numbers and categories only: no prompts, replies or tool arguments.',
    loading: 'Loading the telemetry settings…',
    loadFailed: (reason: string) => `Could not load the telemetry settings: ${reason}`,
    unsupported: 'The daemon on this computer is too old for this setting. Update Bytezard Lead.',
    switchLabel: 'Recording',
    on: 'On',
    off: 'Off',
    switchNote: 'When it is off, nothing is recorded and nothing is kept in memory.',
    samplingTitle: 'Sampling',
    samplingIntro: 'The system keeps this share of ordinary traces. It always keeps a trace with an error (also a tool error) or a slow part.',
    rateLabels: {
      leadTurn: (leadName: string) => `${leadName}'s turns`,
      executorRun: () => 'Executor runs',
      reviewerRun: () => 'Reviewer runs',
    } satisfies Record<TelemetryRateKey, (leadName: string) => string>,
    percent: (value: number) => `${value}%`,
    rateNote: 'At 0%, only traces with an error or a slow part are kept.',
    slowTitle: 'Slow thresholds',
    slowLabels: {
      modelCall: 'One model call',
      toolCall: 'One tool call',
      leadTurn: (leadName: string) => `One turn of ${leadName}`,
      run: 'One run',
    },
    secondsValue: (ms: number) => `${seconds(ms)} s`,
    minutesValue: (ms: number) => `${minutes(ms)} min`,
    otherValue: (text: string) => `Now: ${text}.`,
    retentionTitle: 'Retention',
    daysLabel: 'Days to keep',
    daysValue: (days: number) => (days === 1 ? '1 day' : `${days} days`),
    sizeLabel: 'Largest total size',
    sizeValue: (mb: number) => `${mb} MB`,
    retentionNote: 'When the files reach either limit, the system deletes the oldest day first.',
    usageLabel: 'On disk now',
    usage: (mb: string, files: number, days: number) =>
      `${mb} MB in ${files === 1 ? '1 file' : `${files} files`}, ${days === 1 ? '1 day' : `${days} days`}`,
    writeFailures: (count: number) => (count === 1 ? '1 write failed since the daemon started.' : `${count} writes failed since the daemon started.`),
    saving: 'Saving…',
    failed: (reason: string) => `Not saved: ${reason}`,
    footnote: (leadName: string) =>
      `Each change saves at once. New traces use the new values. ${leadName} can change these settings too. Use \`plc telemetry\` to look at the data.`,
  },
  zh: {
    title: '本机遥测',
    intro: (leadName) =>
      `这台电脑记下 ${leadName} 的回合和每次执行里模型调用、工具调用的耗时和 token。数据只存在数据目录里。只记数字和类别，不记提示词、回复和工具参数。`,
    loading: '正在读取遥测设置…',
    loadFailed: (reason) => `没有读到遥测设置：${reason}`,
    unsupported: '这台电脑上的 daemon 太旧，没有这一项。请更新 Bytezard Lead。',
    switchLabel: '记录',
    on: '开',
    off: '关',
    switchNote: '关掉以后什么都不记，内存里也不留。',
    samplingTitle: '采样',
    samplingIntro: '普通的 trace 按这个比例留下。有错误（包括工具出错）或者有慢的部分的 trace 一律留下。',
    rateLabels: {
      leadTurn: (leadName) => `${leadName} 的回合`,
      executorRun: () => '执行者',
      reviewerRun: () => '核查员',
    },
    percent: (value) => `${value}%`,
    rateNote: '设成 0% 时只留出错的和慢的。',
    slowTitle: '慢阈值',
    slowLabels: {
      modelCall: '一次模型调用',
      toolCall: '一次工具调用',
      leadTurn: (leadName) => `${leadName} 的一个回合`,
      run: '一次执行',
    },
    secondsValue: (ms) => `${seconds(ms)} 秒`,
    minutesValue: (ms) => `${minutes(ms)} 分钟`,
    otherValue: (text) => `现在是 ${text}。`,
    retentionTitle: '保留',
    daysLabel: '保留天数',
    daysValue: (days) => `${days} 天`,
    sizeLabel: '总量上限',
    sizeValue: (mb) => `${mb} MB`,
    retentionNote: '文件到了任何一个上限，系统从最旧的一天删起。',
    usageLabel: '现在的占用',
    usage: (mb, files, days) => `${mb} MB，${files} 个文件，${days} 天`,
    writeFailures: (count) => `daemon 启动以来有 ${count} 次写盘失败。`,
    saving: '正在保存…',
    failed: (reason) => `没有保存：${reason}`,
    footnote: (leadName) => `每项改了马上保存，新开始的 trace 用新的值。${leadName} 也能改这些设置。看数据用 \`plc telemetry\`。`,
  },
});
