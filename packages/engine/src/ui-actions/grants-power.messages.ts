// Lead 在用户本人这一轮里代他做的放权操作（工单 #890）：「Lead 动态」卡上的那一句和撤销按钮上的字。
// 写进事件 payload，按写入时用户选的语言（store 的 getLocale）写；以后换语言，旧记录不重写。
import { defineMessages } from "@pi-lead-child/protocol";

export const grantsPowerMessages = defineMessages({
  en: {
    allowWrites: (lead: string, label: string, reason: string) =>
      `${lead} turned on writing as you in ${label}, because you asked in the conversation. Why: ${reason}. `
      + `To undo it, tell ${lead} to stop writing as you, or turn it off in Settings → Channels → Connection.`,
    undo: "Undo",
  },
  zh: {
    allowWrites: (lead, label, reason) => `${lead} 照你在会话里说的，打开了${label}的「代你往来源里写」。原因：${reason}。`
      + `要撤销，跟 ${lead} 说「先别替我发了」，或者在设置 → 消息通道 → 连接方式里关掉。`,
    undo: "撤销",
  },
});
