// 信号源很久没同步成功时给用户的通知（工单 #685）。按写入时用户的语言写。
import { defineMessages, type Locale } from "@pi-lead-child/protocol";

const signalSourceMessages = defineMessages({
  en: {
    staleTitle: (label: string, when: string) => `"${label}" has not synced since ${when}`,
    staleReason: (when: string, reason: string) => `All syncs since ${when} failed. Last reason: ${reason}`,
    staleAgenda: "The agenda and the meeting reminders from this source stopped at the same time.",
    staleBlocked: (connection: string) =>
      `The connection ${connection} cannot be used now. When it works again, the source runs again by itself.`,
    stalePaused: "The source stopped after repeated errors. It needs a fix before it can run again.",
    staleRetrying: "The source tries again on its schedule.",
  },
  zh: {
    staleTitle: (label, when) => `「${label}」从 ${when} 起没有同步成功`,
    staleReason: (when, reason) => `${when} 以后每一次同步都失败了。最后一次的原因：${reason}`,
    staleAgenda: "这个信号源带的日程和会前提醒也停在这个时间。",
    staleBlocked: (connection) => `连接 ${connection} 现在用不了。连接恢复以后，信号源会自己接着跑。`,
    stalePaused: "信号源连续出错，已经暂停，要修好才能再跑。",
    staleRetrying: "信号源会按时间继续重试。",
  },
});

export function signalSourceText(locale: Locale) {
  return signalSourceMessages(locale);
}

const pad = (value: number) => String(value).padStart(2, "0");

/** 短格式的时间：11-24 19:59，按 daemon 的时区（用户自己的机器）。 */
export function shortLocalTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
