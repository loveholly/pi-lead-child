// 控件的数据来自信号源、信号源同步失败时，控件上的一句原因（工单 #685）。按读的时候用户的语言写。
import { defineMessages } from "@pi-lead-child/protocol";

export const widgetUpstreamMessages = defineMessages({
  en: {
    failing: (label: string, reason: string) => `The data comes from the signal source "${label}", and its sync fails now: ${reason}`,
    paused: (label: string, reason: string) =>
      `The data comes from the signal source "${label}", which stopped after repeated errors: ${reason}`,
    missing: (name: string) => `The data comes from the signal source ${name}, which no longer exists.`,
    unknown: "unknown",
  },
  zh: {
    failing: (label, reason) => `数据来自信号源「${label}」，它现在同步失败：${reason}`,
    paused: (label, reason) => `数据来自信号源「${label}」，它连续出错，已经暂停：${reason}`,
    missing: (name) => `数据来自信号源 ${name}，这个信号源已经不在了。`,
    unknown: "原因不明",
  },
});
