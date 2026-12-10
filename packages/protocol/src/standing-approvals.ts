// 常设规则（工单 #621 的方案，#634 是第 1 期）：用户在确认卡上点「以后同类都允许」，daemon 写一条窄的规则。以后同一类操作
// 不发卡，直接做，留记录，能撤销。
// - 存在 plc.db 的 standing_approvals 表（store 的 standing-approvals.ts，迁移 v69）。
// - 种类是固定的 5 种，没有「全部允许」，也没有通配的程序名。匹配条件（match）每种一个严格的 schema，匹配是每个字段都相等。
//   第 1 期只接 host_command 和 connection_write；另外 3 种的 schema 先定下来，第 2 期接。
// - 底线在查规则之前判断（engine 的 standing-approvals/floors.ts），建规则时也判断。
// - 写入只经操作层的三个操作：standing_approvals.create（user_direct）、standing_approval.revoke（lead_allowed）、
//   standing_approval.resume（user_direct）。页面（POST /v1/actions/...）和 Lead 的 perform_action 调同一个定义。
// - 规则不自动过期（用户 2026-12-09）。单条规则连续 2 次被否决就暂停，暂停只能由用户恢复。
// 这个文件不 import index.ts（index.ts 从这里 re-export，反过来会循环）。
import { Type, type Static, type TProperties, type TSchema } from "typebox";
import { registerEventKind, type EventKindDefinition } from "./events.ts";

const StrictObject = <T extends TProperties>(properties: T) =>
  Type.Object(properties, { additionalProperties: false });
const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema, Type.Null()]);
const Name = Type.String({ minLength: 1, maxLength: 200 });

export const STANDING_APPROVAL_KINDS = [
  "host_command", "ticket_action_external", "timer_request", "connection_write", "signal_write",
] as const;
export type StandingApprovalKind = typeof STANDING_APPROVAL_KINDS[number];

// 第 1 期接上的种类。别的种类建不了规则（create 拒绝），查规则时也不会命中。
export const STANDING_APPROVAL_LIVE_KINDS: readonly StandingApprovalKind[] = ["host_command", "connection_write"];

// 单条规则连续这么多次被否决就暂停（用户 2026-12-09）。
export const STANDING_APPROVAL_VETO_LIMIT = 2;

// host_command 的两种范围（用户 2026-12-09：缺省 prefix）：
//   prefix：「<程序> <子命令>」开头的命令。子命令是第一个不以 - 开头的参数，没有时为 null。
//   exact：完全相同的命令。
// root：命令在哪个目录下跑。Lead 的临时目录（lead-scratch）里的任何目录算同一个根；别的目录按卡上那个目录本身算。
export const HostCommandMatchSchema = Type.Union([
  StrictObject({
    mode: Type.Literal("prefix"),
    program: Name,
    subcommand: Nullable(Name),
    root: Type.String({ minLength: 1, maxLength: 1_000 }),
  }),
  StrictObject({
    mode: Type.Literal("exact"),
    command: Type.String({ minLength: 1, maxLength: 400 }),
    root: Type.String({ minLength: 1, maxLength: 1_000 }),
  }),
]);
export type HostCommandMatch = Static<typeof HostCommandMatchSchema>;
export type HostCommandScope = HostCommandMatch["mode"];

// connection_write：连接的 key 和工具名。
export const ConnectionWriteMatchSchema = StrictObject({ connection: Name, tool: Name });
export type ConnectionWriteMatch = Static<typeof ConnectionWriteMatchSchema>;

// 第 2 期：外部的一轮里的工单操作。sources 是这一轮外部内容的来源种类（排好序）；ticketId 为 null 时是所有工单。
export const TicketActionExternalMatchSchema = StrictObject({
  action: Name,
  sources: Type.Array(Name, { minItems: 1, maxItems: 20 }),
  ticketId: Nullable(Type.Integer({ minimum: 1 })),
});

// 第 2 期：外部的人要求设的定时器。sender 为 null 时是这个频道里的人；maxCostLevel 是代价档位的上限。
export const TimerRequestMatchSchema = StrictObject({
  channel: Name,
  sender: Nullable(Name),
  timerKind: Name,
  outward: Type.Union([Type.Literal("none"), Type.Literal("dm"), Type.Literal("channel")]),
  maxCostLevel: Type.Integer({ minimum: 0, maximum: 10 }),
});

// 第 2 期：信号源叫醒的一轮里的连接写入。
export const SignalWriteMatchSchema = StrictObject({ source: Name, connection: Name, tool: Name });

export const STANDING_APPROVAL_MATCH_SCHEMAS = {
  host_command: HostCommandMatchSchema,
  ticket_action_external: TicketActionExternalMatchSchema,
  timer_request: TimerRequestMatchSchema,
  connection_write: ConnectionWriteMatchSchema,
  signal_write: SignalWriteMatchSchema,
} as const satisfies Record<StandingApprovalKind, TSchema>;

export type StandingApprovalMatchOf<K extends StandingApprovalKind> = Static<typeof STANDING_APPROVAL_MATCH_SCHEMAS[K]>;

export const StandingApprovalKindSchema = Type.Union([
  Type.Literal("host_command"), Type.Literal("ticket_action_external"), Type.Literal("timer_request"), Type.Literal("connection_write"),
  Type.Literal("signal_write"),
]);

// 一条规则现在的样子（页面和 Lead 读它）。
export const StandingApprovalDtoSchema = StrictObject({
  id: Type.Integer({ minimum: 1 }),
  kind: StandingApprovalKindSchema,
  match: Type.Record(Type.String(), Type.Unknown()),
  // 给人看的一句话，例如「`brew upgrade` 开头的命令」。
  summary: Type.String(),
  // 来自哪张卡（rcc_ 或 cfm_ 开头的确认号）。
  sourceCard: Type.String(),
  // 哪台设备确认的。
  bindingId: Nullable(Type.Integer()),
  createdBy: Type.String(),
  createdAt: Type.String(),
  useCount: Type.Integer({ minimum: 0 }),
  lastUsedAt: Nullable(Type.String()),
  consecutiveVetoes: Type.Integer({ minimum: 0 }),
  pausedAt: Nullable(Type.String()),
  pausedReason: Nullable(Type.String()),
  revokedAt: Nullable(Type.String()),
  revokedBy: Nullable(Type.String()),
  state: Type.Union([Type.Literal("active"), Type.Literal("paused"), Type.Literal("revoked")]),
});
export type StandingApprovalDto = Static<typeof StandingApprovalDtoSchema>;

// standing_approvals.create 的输入（POST /v1/actions/standing_approvals/lead/create 的请求体）。只有卡的编号和范围选项：
// 规则的内容从卡上存下的操作算出来，不从请求里读，所以 Lead 和外部的话都改不了范围。
export const CreateStandingApprovalRequestSchema = StrictObject({
  card: Type.String({ pattern: "^(rcc|cfm)_[A-Za-z0-9_-]{8,64}$" }),
  // 只对 run_on_host 的卡有用；缺省 prefix（用户 2026-12-09）。
  scope: Type.Optional(Type.Union([Type.Literal("prefix"), Type.Literal("exact")])),
});
export type CreateStandingApprovalRequest = Static<typeof CreateStandingApprovalRequestSchema>;

export const RevokeStandingApprovalRequestSchema = StrictObject({});
export const ResumeStandingApprovalRequestSchema = StrictObject({});

// ——— 事件 ———

export const STANDING_APPROVAL_CREATED_KIND = "standing_approval.created";
export const STANDING_APPROVAL_USED_KIND = "standing_approval.used";
export const STANDING_APPROVAL_VETOED_KIND = "standing_approval.vetoed";
export const STANDING_APPROVAL_PAUSED_KIND = "standing_approval.paused";
export const STANDING_APPROVAL_RESUMED_KIND = "standing_approval.resumed";
export const STANDING_APPROVAL_REVOKED_KIND = "standing_approval.revoked";

/** 事件的对象键：standing_approval:<编号>。 */
export function standingApprovalEntityKey(id: number): string {
  return `standing_approval:${id}`;
}

const RuleRef = {
  id: Type.Integer({ minimum: 1 }),
  kind: StandingApprovalKindSchema,
  summary: Type.String(),
};

export const StandingApprovalCreatedPayloadSchema = Type.Object({
  ...RuleRef,
  match: Type.Record(Type.String(), Type.Unknown()),
  sourceCard: Type.String(),
  bindingId: Nullable(Type.Integer()),
  createdBy: Type.String(),
});

// 一次按规则直接做的事。authority 总是 standing：不是用户本人做的，是凭这条规则做的。
export const StandingApprovalUsedPayloadSchema = Type.Object({
  ...RuleRef,
  authority: Type.Literal("standing"),
  // 做了什么：host_command 是命令和目录，connection_write 是连接和工具。不放参数原文。
  operation: Type.Record(Type.String(), Type.Unknown()),
  useCount: Type.Integer({ minimum: 1 }),
});

// 用户否决了一次（例如在同一种类、只差一个字段的卡上点了「不」）。
export const StandingApprovalVetoedPayloadSchema = Type.Object({
  ...RuleRef,
  source: Type.String(),
  consecutiveVetoes: Type.Integer({ minimum: 1 }),
});

export const StandingApprovalPausedPayloadSchema = Type.Object({ ...RuleRef, reason: Type.String() });
export const StandingApprovalResumedPayloadSchema = Type.Object({ ...RuleRef, by: Type.String() });
export const StandingApprovalRevokedPayloadSchema = Type.Object({ ...RuleRef, by: Type.String(), reason: Type.String() });

export const STANDING_APPROVAL_EVENT_KINDS: readonly EventKindDefinition[] = [
  {
    kind: STANDING_APPROVAL_CREATED_KIND, sources: ["system"], payload: StandingApprovalCreatedPayloadSchema,
    description: "用户在确认卡上定了一条常设规则：以后同一类操作不发卡，直接做。",
  },
  {
    kind: STANDING_APPROVAL_USED_KIND, sources: ["system"], payload: StandingApprovalUsedPayloadSchema,
    description: "按用户的常设规则直接做了一次，没有发确认卡。",
  },
  {
    kind: STANDING_APPROVAL_VETOED_KIND, sources: ["system"], payload: StandingApprovalVetoedPayloadSchema,
    description: "用户否决了一次常设规则覆盖的同类操作。",
  },
  {
    kind: STANDING_APPROVAL_PAUSED_KIND, sources: ["system"], payload: StandingApprovalPausedPayloadSchema,
    description: "一条常设规则连续被否决，暂停了：同一类操作回到发卡，等用户恢复。",
  },
  {
    kind: STANDING_APPROVAL_RESUMED_KIND, sources: ["system"], payload: StandingApprovalResumedPayloadSchema,
    description: "用户恢复了一条暂停的常设规则。",
  },
  {
    kind: STANDING_APPROVAL_REVOKED_KIND, sources: ["system"], payload: StandingApprovalRevokedPayloadSchema,
    description: "一条常设规则被撤销了。以前凭它做过的事仍然能找到它。",
  },
];

for (const definition of STANDING_APPROVAL_EVENT_KINDS) registerEventKind(definition);
