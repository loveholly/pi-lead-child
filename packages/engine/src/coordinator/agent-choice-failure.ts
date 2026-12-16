// 没有允许的执行者和模型（工单 #735）：用户定的缺省执行者不能用，按规则挑的下一个候选也都被用户停用的执行器或模型家族挡住了。
// 这时不派、不悄悄换到停用的那一家，而是报一条要用户处理的故障（inbox 的 blocker，叫醒 Lead，界面上「等你」能看到）。
// 同一个入口的同一类故障共用一个键：还没处理时重复的报告并进去，不成风暴。
import { addInbox, type Db } from "@pi-lead-child/store";

export type AgentChoiceEntry = "channel_task";

const ENTRY_WORDS: Record<AgentChoiceEntry, string> = {
  channel_task: "通道派的子 agent",
};

export const NO_ALLOWED_AGENT_KIND = "no_allowed_agent";

export function reportNoAllowedAgent(db: Db, args: { entry: AgentChoiceEntry; reason: string; subject?: string }): void {
  const what = args.subject ? `${ENTRY_WORDS[args.entry]}（${args.subject}）` : ENTRY_WORDS[args.entry];
  addInbox(db, {
    dedupScope: `${NO_ALLOWED_AGENT_KIND}:${args.entry}`,
    severity: "blocker",
    source: "structural",
    summary: `${what}没有派出去：没有允许的执行者和模型。${args.reason}`.slice(0, 600),
    payload: {
      kind: NO_ALLOWED_AGENT_KIND, entry: args.entry, reason: args.reason, wakeLead: true, needsUser: true,
      nextStep: "在设置 → 执行器里改缺省执行者，或者重新启用一个执行器或模型家族；改好以后回到通道卡重新派活。",
    },
    repeatKey: `${NO_ALLOWED_AGENT_KIND}:${args.entry}`,
  });
}
