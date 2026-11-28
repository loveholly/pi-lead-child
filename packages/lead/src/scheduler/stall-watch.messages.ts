// 「模型无响应」的一轮失败时写进回合记录、顶栏技术详情和日志的句子（stall-watch.ts，#594）。按写入时用户选的语言写。
import { defineMessages } from "@pi-lead-child/protocol";

export const stallMessages = defineMessages({
  en: {
    firstOutput: (seconds: number) => `The model did not respond: no output ${seconds} s after the request`,
    streamIdle: (seconds: number) => `The model did not respond: its output stopped for ${seconds} s`,
    emptyRedLine: "The model did not respond: the turn reached the in-place budget without one word or one tool call",
  },
  zh: {
    firstOutput: (seconds) => `模型无响应：请求发出后 ${seconds} 秒没有输出`,
    streamIdle: (seconds) => `模型无响应：输出停了 ${seconds} 秒`,
    emptyRedLine: "模型无响应：这一轮到了就地预算，模型一个字都没有输出，也没有调工具",
  },
});
