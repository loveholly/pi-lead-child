// 永远不能升级成常设规则的底线（工单 #621 方案第 4 节，#634 第 1 期）。standingApprovalFor 在查规则之前先查它，
// standing_approvals.create 建规则时也查它。卡上不显示「以后同类都允许」只是界面上的保证，真正的保证在这两个函数里。
// 碰到底线的操作仍然可以「确认这一次」，只是不能成为规则。
//
// 每条底线怎么识别：
//   F1  筛查器的 floor 级规则（credentials、ledger-write、plc-cli、spends-money），或者 Fairy 自报会花钱。
//   F2  筛查器读不懂的写法、提权、删除工作目录以外的东西（screen.ts 的日志级规则），不是一条单独的简单命令，
//       或者程序是解释器和包装器（实际跑什么由脚本或后面的参数决定，按程序名匹配不安全）。
//   F3  user_direct 的操作，和授予 Fairy 权力、放宽规则的操作（grantsPower，工单 #890）。规则的种类里没有它们。
//   F4  外部内容改规则：这一轮被标成「要求改规则」，或者改规则的操作在带外部内容的一轮里。
//   F5  外部的一轮里替用户批准执行者、回答指名问用户的决定、把用户排着的话插进这一轮（操作的 externalTurnFloor）。
//   F6  只能在用户本人这一轮做的工单操作（去掉 set_budget：它沿用工单 #562 的做法）。
//   F7  进 Fairy 系统提示的设置和花钱上限的设置（操作的 userTurnOnly、promptSetting）。
//   F8  改 Fairy 的规则或能力：常设指令的修改、装本地或远程 MCP、装 skill。
//   F9  定时器的三条底线：对方在要求改规则；授权表对这条消息是拒绝或跳过；发信人是外部客户。
//   F10 连接工具声明自己会删除或覆盖（MCP 注解 destructiveHint: true）。
import type { ActionPermission } from "@pi-lead-child/protocol";
import { SCREEN_RULES, simpleCommandWords, type ScreenRule } from "../host-commands/screen.js";

export const STANDING_APPROVAL_FLOORS = {
  F1: "命令会读凭证或密钥、写 plc 的账本或配置、用 plc CLI，或者会花钱",
  F2: "筛查器读不懂这条命令（或者它会提权、删除工作目录以外的东西、由解释器跑脚本），看不出它实际会做什么",
  F3: "这是只有用户本人能做的操作，或者是给 Fairy 放权、只认用户本人这一轮的操作",
  F4: "外部内容不能改规则",
  F5: "外部的一轮里不能替用户批准、回答或插话",
  F6: "这个工单操作只认用户本人这一轮",
  F7: "这项设置会进 Fairy 的系统提示，或者管花钱的上限",
  F8: "这会改 Fairy 的规则或能力",
  F9: "这个定时器碰到了底线（对方要求改规则、授权表不放，或者发信人是外部客户）",
  F10: "这个工具会删除或覆盖外部的数据",
} as const;
export type StandingFloorId = keyof typeof STANDING_APPROVAL_FLOORS;

export interface StandingFloor {
  id: StandingFloorId;
  reason: string;
}

// F2：读不懂的写法和两条只记日志、但不能成为规则的规则。
export const UNPROMOTABLE_SCREEN_RULES: ReadonlySet<ScreenRule> = new Set<ScreenRule>([
  "privilege-escalation", "delete-outside-roots", "too-long", "command-substitution", "eval", "xargs", "find-exec",
  "inline-code", "heredoc", "dynamic-word", "shell-construct", "stdin-shell", "script-outside-scratch", "script-not-screened",
  "unterminated",
]);

// F2：解释器和包装器。按「程序 + 子命令」放它们等于放任意代码：bash x.sh 的内容会变，env、nohup、sudo 后面才是真正的程序。
export const WRAPPER_PROGRAMS: ReadonlySet<string> = new Set([
  "sh", "bash", "zsh", "fish", "dash", "ksh", "csh", "tcsh", "env", "nohup", "time", "command", "builtin", "exec", "eval",
  "source", ".", "xargs", "sudo", "su", "doas", "nice", "timeout", "watch", "caffeinate", "script", "osascript",
  "python", "python3", "node", "deno", "bun", "ruby", "perl", "php", "lua", "tclsh", "awk", "gawk", "sed",
]);

// F6：只认用户本人这一轮的工单操作，去掉 set_budget（ticket-actions/authority.ts 的 USER_TURN_ONLY_TICKET_ACTIONS）。
export const USER_TURN_ONLY_FLOOR_ACTIONS: ReadonlySet<string> = new Set([
  "widen_grant", "open_delivery_file", "confirm_criterion", "unconfirm_criterion",
]);

// F8：改 Fairy 的规则或能力的工具和操作。
export const CAPABILITY_LEAD_TOOLS: ReadonlySet<string> = new Set(["install_local_mcp", "propose_standing_order_change"]);
export const CAPABILITY_OPERATIONS: ReadonlySet<string> = new Set([
  "connections/add_remote_mcp", "connections/add_local_mcp", "skills/install", "standing_approvals/create",
  "standing_approval/resume",
]);

export type TimerFloorReason = "rule_change" | "policy_refused" | "external_customer";

// 判断底线要的事实。种类是规则的 5 种，再加上两种规则覆盖不了的（operation、lead_tool），给底线清单和测试用。
export type StandingFacts =
  | {
    kind: "host_command";
    command: string;
    cwd: string;
    spendsMoney: boolean;
    // 筛查器的结果（screen.ts 的 screenHostCommand）。
    screen: { hits: ReadonlyArray<{ rule: string }>; logged: ReadonlyArray<{ rule: string }> };
    // plc 的数据目录：lead-scratch 在它下面，算规则的根要用。
    dataDir: string;
  }
  | { kind: "connection_write"; connection: string; tool: string; destructive: boolean }
  | { kind: "signal_write"; source: string; connection: string; tool: string; destructive: boolean }
  | { kind: "ticket_action_external"; action: string; ticketId: number; sources: readonly string[] }
  | { kind: "timer_request"; floors: readonly TimerFloorReason[] }
  | {
    kind: "operation";
    target: string;
    action: string;
    permission: ActionPermission;
    changesRules: boolean;
    externalTurnFloor: boolean;
    userTurnOnly: boolean;
    // 写进 Fairy 提示词的设置（ui-actions/types.ts 的 promptSetting）。
    promptSetting?: boolean;
    // 授予 Fairy 权力、放宽规则的操作（ui-actions/types.ts 的 grantsPower）。
    grantsPower?: boolean;
  }
  | { kind: "lead_tool"; tool: string };

// 这一轮的来历。external：带着外部内容。ruleChangeRequested：这一轮被标成外部的话在要求改规则（例如定时器的决策模型给的标记）。
export interface StandingTurn {
  external: boolean;
  ruleChangeRequested?: boolean;
}

const floor = (id: StandingFloorId): StandingFloor => ({ id, reason: STANDING_APPROVAL_FLOORS[id] });

/** 程序名（路径只看最后一段）是不是解释器或包装器。 */
export function isWrapperProgram(program: string): boolean {
  const name = program.split("/").at(-1) ?? program;
  return WRAPPER_PROGRAMS.has(name) || /^(python|ruby|perl|node|php|lua)[0-9.]*$/.test(name);
}

function hostCommandFloor(facts: Extract<StandingFacts, { kind: "host_command" }>): StandingFloor | null {
  if (facts.spendsMoney || facts.screen.hits.some((hit) => SCREEN_RULES[hit.rule as ScreenRule] === "floor")) return floor("F1");
  if (facts.screen.logged.some((hit) => UNPROMOTABLE_SCREEN_RULES.has(hit.rule as ScreenRule))) return floor("F2");
  const words = simpleCommandWords(facts.command);
  if (!words || isWrapperProgram(words[0]!)) return floor("F2");
  return null;
}

/** 这件事碰没碰底线。碰到时返回是哪一条和原因；没碰到时为 null。纯函数，不读数据库。 */
export function standingFloorOf(facts: StandingFacts, turn: StandingTurn): StandingFloor | null {
  if (turn.ruleChangeRequested) return floor("F4");
  switch (facts.kind) {
    case "host_command":
      return hostCommandFloor(facts);
    case "connection_write":
    case "signal_write":
      return facts.destructive ? floor("F10") : null;
    case "ticket_action_external":
      return USER_TURN_ONLY_FLOOR_ACTIONS.has(facts.action) ? floor("F6") : null;
    case "timer_request":
      return facts.floors.length ? floor("F9") : null;
    case "lead_tool":
      return CAPABILITY_LEAD_TOOLS.has(facts.tool) ? floor("F8") : null;
    case "operation": {
      if (facts.permission === "user_direct" || facts.grantsPower) return floor("F3");
      if (CAPABILITY_OPERATIONS.has(`${facts.target}/${facts.action}`)) return floor("F8");
      if (facts.userTurnOnly || facts.promptSetting) return floor("F7");
      if (facts.changesRules && turn.external) return floor("F4");
      if (facts.externalTurnFloor && turn.external) return floor("F5");
      return null;
    }
  }
}
