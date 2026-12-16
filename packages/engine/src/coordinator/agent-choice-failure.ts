// 没有允许的执行者和模型（工单 #735）：用户定的缺省执行者不能用，按规则挑的下一个候选也都被用户停用的执行器或模型家族挡住了。
// 这时不派、不悄悄换到停用的那一家，而是报一条要用户处理的故障（inbox 的 blocker，叫醒 Lead，界面上「等你」能看到）。
// 同一个入口的同一类故障共用一个键：还没处理时重复的报告并进去，不成风暴。
// 派发队列（工单 #741）：工单点名的执行器上，用户定的缺省模型和这个执行器自己的缺省模型都属于停用的家族。请求挂起，键按工单分开。
import { addInbox, type Db } from "@pi-lead-child/store";

export type AgentChoiceEntry = "channel_task" | "executor_dispatch" | "reviewer_dispatch";

const ENTRY_WORDS: Record<AgentChoiceEntry, string> = {
  channel_task: "通道派的子 agent",
  executor_dispatch: "执行",
  reviewer_dispatch: "核查",
};

const NEXT_STEPS: Record<AgentChoiceEntry, string> = {
  channel_task: "在设置 → 执行器里改缺省执行者，或者重新启用一个执行器或模型家族；改好以后回到通道卡重新派活。",
  executor_dispatch: "在设置 → 执行器里改缺省执行者，或者重新启用这一家的模型，挂起的请求自动放行；"
    + "也可以由 Lead 用 recover_ticket_run 或 set_run_profile 给这张工单换一个允许的模型或执行器。",
  reviewer_dispatch: "在设置 → 执行器里改缺省核查员，或者重新启用这一家的模型，挂起的核查自动放行；"
    + "也可以由 Lead 用 change_reviewer 给这张工单换一个核查员。",
};

export const NO_ALLOWED_AGENT_KIND = "no_allowed_agent";

export function reportNoAllowedAgent(
  db: Db, args: { entry: AgentChoiceEntry; reason: string; subject?: string; itemId?: number; dispatchRequestId?: number },
): void {
  const what = args.itemId !== undefined
    ? `工单 #${args.itemId} 的${ENTRY_WORDS[args.entry]}`
    : args.subject ? `${ENTRY_WORDS[args.entry]}（${args.subject}）` : ENTRY_WORDS[args.entry];
  const key = `${NO_ALLOWED_AGENT_KIND}:${args.entry}${args.itemId !== undefined ? `:item:${args.itemId}` : ""}`;
  addInbox(db, {
    ...(args.itemId !== undefined ? { itemId: args.itemId } : {}),
    dedupScope: key,
    severity: "blocker",
    source: "structural",
    summary: `${what}没有派出去：没有允许的执行者和模型。${args.reason}`.slice(0, 600),
    payload: {
      kind: NO_ALLOWED_AGENT_KIND, entry: args.entry, reason: args.reason, wakeLead: true, needsUser: true,
      ...(args.dispatchRequestId !== undefined ? { dispatchRequestId: args.dispatchRequestId } : {}),
      nextStep: NEXT_STEPS[args.entry],
    },
    repeatKey: key,
  });
}
