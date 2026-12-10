// Fairy 这一侧的常设规则（工单 #621 方案 3.4 节，#634 第 1 期）。两个发卡点在发卡之前调这里：
//   - run_on_host（tools.ts）：authorizationCardResult 发卡之前。
//   - 连接写入（connection-tools.ts）：hub.requestWrite 之前。
// 命中规则时，这里先记一次使用（使用次数加一、写 standing_approval.used），调用方再按原来「用户点了确认」的路径执行：
// run_on_host 用 runRecordedHostCommand（host_command.started 记 authority: standing 和规则编号），连接写入用
// hub.callTool(confirmed: true)。底线、匹配和熔断在 engine 的 standing-approvals/。
import type { ConnectionHub } from "@pi-lead-child/connections";
import {
  redactHostText, standingApprovalFor, useStandingApproval,
  type ScreenResult, type StandingTurn,
} from "@pi-lead-child/engine";
import type { Db, StandingApprovalRow } from "@pi-lead-child/store";
import { screenHostCommandFor } from "./hands.js";
import { externalContentOf, type TurnOriginDeps } from "./turn-origin.js";

/** 这一轮的来历，给底线判断：带没带外部内容。 */
export function standingTurnOf(deps: TurnOriginDeps): StandingTurn {
  return { external: externalContentOf(deps) !== null };
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

/**
 * run_on_host 发卡之前：这条命令有没有用户的常设规则。有时记下这一次使用，返回规则和筛查结果；没有、碰到底线、
 * 或者规则在这期间被撤销或暂停了时为 null（照旧发卡）。
 */
export function standingHostCommand(
  db: Db, deps: TurnOriginDeps,
  input: { command: string; cwd: string; spendsMoney: boolean; dataDir: string; home?: string },
): { rule: StandingApprovalRow; screen: ScreenResult } | null {
  const screen = screenHostCommandFor(db, input);
  const found = standingApprovalFor(db, {
    kind: "host_command", command: input.command, cwd: input.cwd, spendsMoney: input.spendsMoney, screen, dataDir: input.dataDir,
  }, standingTurnOf(deps));
  if (!found || !("rule" in found)) return null;
  const used = useStandingApproval(db, found.rule, { command: clip(redactHostText(input.command), 400), cwd: input.cwd });
  return used ? { rule: used, screen } : null;
}

/**
 * 连接写入要确认时，发卡之前：这个连接的这个工具有没有用户的常设规则。有时记下这一次使用，返回规则；没有时为 null。
 */
export function standingConnectionWrite(
  db: Db, deps: TurnOriginDeps, hub: Pick<ConnectionHub, "isDestructiveTool">, connection: string, tool: string,
): StandingApprovalRow | null {
  const found = standingApprovalFor(db, {
    kind: "connection_write", connection, tool, destructive: hub.isDestructiveTool(connection, tool),
  }, standingTurnOf(deps));
  if (!found || !("rule" in found)) return null;
  return useStandingApproval(db, found.rule, { connection, tool });
}

/** 工具结果开头写的一句：按哪条规则直接做的。Fairy 据此在用户问起时说清是哪条规则。 */
export function standingNote(rule: StandingApprovalRow, what: string): string {
  return `按用户的常设规则「${rule.summary}」（第 ${rule.id} 条）直接${what}，没有发确认卡。`
    + `用户要收回时，用 perform_action 的 standing_approval / ${rule.id} / revoke 撤销它。`;
}
