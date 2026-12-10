// 常设规则的三个操作（工单 #621 方案 3.5 节，#634 第 1 期）。页面（POST /v1/actions/standing_approvals/lead/create、
// /v1/actions/standing_approval/<编号>/revoke、.../resume）和 Lead 的 perform_action 调同一个定义。
//   - standing_approvals.create：user_direct，改规则。它给 Fairy 权力，Lead 调用总是被拒绝。参数只有卡的编号和范围选项，
//     规则的内容从卡上存下的操作算出来，不从请求里读。建之前先查底线：碰到底线的卡直接拒绝。
//   - standing_approval.revoke：lead_allowed，不改规则。撤销只收回权力，和免沙箱的 disable 一样，Fairy 也能撤。
//   - standing_approval.resume：user_direct，改规则。恢复被熔断暂停的规则，只有用户本人能做。
// 第 1 期能定规则的卡：run_on_host 的确认卡（rcc_ 开头）和连接写入的确认卡（cfm_ 开头）。
import { dataDir as defaultDataDir } from "@pi-lead-child/core";
import {
  STANDING_APPROVAL_CREATED_KIND, STANDING_APPROVAL_RESUMED_KIND, STANDING_APPROVAL_REVOKED_KIND, standingApprovalEntityKey,
  type CreateStandingApprovalRequest, type StandingApprovalDto, type StandingApprovalKind,
} from "@pi-lead-child/protocol";
import {
  appendEvent, getBinding, getStandingApproval, insertStandingApproval, listStandingApprovals, resumeStandingApproval,
  revokeStandingApproval, standingApprovalDtoOf,
  type Db,
} from "@pi-lead-child/store";
import {
  hostCommandMatchFor, standingApprovalSummary, standingFloorOf, type StandingFacts,
} from "../standing-approvals/index.js";
import { AVAILABLE, unavailable } from "../ticket-actions/types.js";
import { hostCommandInputOf } from "./host-commands.js";
import { ruleChangeStoredOperation } from "./rule-change-confirmations.js";
import { UiActionError, type UiActionDefinition, type UiActionRun, type UiActionServices, type UiActionTargetKind } from "./types.js";

export const STANDING_APPROVALS_WHERE = "确认卡上的「以后同类都允许」";

export interface StandingApprovalList {
  rules: StandingApprovalDto[];
}

export const STANDING_APPROVALS_TARGET: UiActionTargetKind<StandingApprovalList> = {
  type: "standing_approvals",
  label: "常设规则",
  idHint: "lead",
  load: (env, id) => (id === "lead" ? { rules: listStandingApprovals(env.db).map(standingApprovalDtoOf) } : null),
  name: () => "常设规则",
  describe: (list) => ({
    rules: list.rules.map((rule) => ({ id: rule.id, kind: rule.kind, summary: rule.summary, state: rule.state, useCount: rule.useCount })),
    words: "用户在确认卡上点「以后同类都允许」定下的规则：同一类操作不再发卡，直接做，账本记规则编号。",
  }),
};

export const STANDING_APPROVAL_TARGET: UiActionTargetKind<StandingApprovalDto> = {
  type: "standing_approval",
  label: "常设规则",
  idHint: "规则的编号（perform_action 列出的 standing_approvals 里的 id，或者工具结果里写的「第 N 条」）",
  load: (env, id) => {
    if (!/^[1-9]\d{0,15}$/u.test(id)) return null;
    const row = getStandingApproval(env.db, Number(id));
    return row ? standingApprovalDtoOf(row) : null;
  },
  name: (rule) => `常设规则「${rule.summary}」`,
  describe: (rule) => ({
    id: rule.id, kind: rule.kind, summary: rule.summary, state: rule.state, useCount: rule.useCount, lastUsedAt: rule.lastUsedAt,
    consecutiveVetoes: rule.consecutiveVetoes, pausedReason: rule.pausedReason,
  }),
};

function resolvedByOf(db: Db, bindingId: number | null): string {
  const binding = bindingId === null ? null : getBinding(db, bindingId);
  return binding ? `user via ${binding.display_name}（binding ${binding.id}）` : "user via page";
}

interface DerivedRule {
  kind: StandingApprovalKind;
  facts: StandingFacts;
  match: Record<string, unknown>;
  label?: string;
}

function servicesOf(services: UiActionServices | undefined) {
  const standing = services?.standingApprovals;
  if (!standing) throw new UiActionError("unavailable", "常设规则的服务还没有启动");
  return standing;
}

/** 从卡上存下的操作算出规则的种类、判断底线要的事实和匹配条件。不从请求里读任何规则的内容。 */
function ruleFromCard(db: Db, input: CreateStandingApprovalRequest, services: UiActionServices | undefined, now: Date): DerivedRule {
  if (input.card.startsWith("rcc_")) {
    const stored = ruleChangeStoredOperation(db, input.card, now);
    if (!stored) throw new UiActionError("invalid_input", `没有确认卡 ${input.card}`);
    if (stored.state === "declined") throw new UiActionError("unavailable", "这张确认卡上点的是「不改」，不能从它定规则");
    const { operation } = stored;
    if (operation.kind !== "lead_tool" || operation.tool !== "run_on_host") {
      throw new UiActionError("unavailable", "这种确认卡还不能定常设规则：现在只有在 Mac 上跑命令和连接写入的卡能定");
    }
    const command = hostCommandInputOf(operation.input);
    const dataDir = services?.dataDir ?? defaultDataDir();
    const screen = servicesOf(services).screenHostCommand({ command: command.command, cwd: command.cwd, spendsMoney: command.spends_money === true });
    const facts: StandingFacts = {
      kind: "host_command", command: command.command, cwd: command.cwd, spendsMoney: command.spends_money === true, screen, dataDir,
    };
    // 碰到底线时这里先返回，下面的匹配条件用不上；没碰到底线时一定是一条单独的简单命令。
    const blocked = standingFloorOf(facts, { external: false });
    if (blocked) throw new UiActionError("forbidden", `这一类每次都要问你，不能定成规则：${blocked.reason}（底线 ${blocked.id}）`);
    const match = hostCommandMatchFor(command.command, command.cwd, dataDir, input.scope ?? "prefix");
    if (!match) throw new UiActionError("forbidden", "这条命令不是一条单独的简单命令，不能定成规则");
    return { kind: "host_command", facts, match };
  }
  const standing = servicesOf(services);
  const write = standing.connectionConfirmation(input.card);
  if (!write) throw new UiActionError("invalid_input", `没有连接写入的确认 ${input.card}（daemon 重启以后，没确认的写入都作废了）`);
  if (write.state === "rejected") throw new UiActionError("unavailable", "这次写入你点的是「不要」，不能从它定规则");
  if (input.scope !== undefined) throw new UiActionError("invalid_input", "连接写入的规则只有一种范围，不要写 scope");
  return {
    kind: "connection_write",
    facts: { kind: "connection_write", connection: write.key, tool: write.tool, destructive: standing.isDestructiveTool(write.key, write.tool) },
    match: { connection: write.key, tool: write.tool },
    label: write.label,
  };
}

function createRule(run: UiActionRun<StandingApprovalList, CreateStandingApprovalRequest>): { rule: StandingApprovalDto; created: boolean } {
  const { db, env } = run;
  const derived = ruleFromCard(db, run.input, env.services, env.now);
  const blocked = standingFloorOf(derived.facts, { external: false });
  if (blocked) throw new UiActionError("forbidden", `这一类每次都要问你，不能定成规则：${blocked.reason}（底线 ${blocked.id}）`);
  const createdBy = resolvedByOf(db, run.bindingId);
  return db.transaction(() => {
    const { row, created } = insertStandingApproval(db, {
      kind: derived.kind, match: derived.match, summary: standingApprovalSummary(derived.kind, derived.match, derived.label),
      sourceCard: run.input.card, bindingId: run.bindingId, createdBy, now: env.now,
    });
    if (created) {
      appendEvent(db, {
        source: "system", kind: STANDING_APPROVAL_CREATED_KIND, entityKey: standingApprovalEntityKey(row.id), level: "record",
        payload: {
          id: row.id, kind: row.kind, summary: row.summary, match: derived.match, sourceCard: row.source_card,
          bindingId: row.binding_id, createdBy,
        },
        occurredAt: env.now.toISOString(),
      });
    }
    return { rule: standingApprovalDtoOf(row), created };
  })();
}

function revokeRule(run: UiActionRun<StandingApprovalDto, unknown>): { rule: StandingApprovalDto } {
  const { db, env, target } = run;
  const by = run.by.actor === "user" ? resolvedByOf(db, run.bindingId) : "lead";
  return db.transaction(() => {
    if (!revokeStandingApproval(db, target.id, by, env.now)) throw new UiActionError("unavailable", "这条规则已经撤销了");
    appendEvent(db, {
      source: "system", kind: STANDING_APPROVAL_REVOKED_KIND, entityKey: standingApprovalEntityKey(target.id), level: "record",
      payload: { id: target.id, kind: target.kind, summary: target.summary, by, reason: run.reason },
      occurredAt: env.now.toISOString(),
    });
    return { rule: standingApprovalDtoOf(getStandingApproval(db, target.id)!) };
  })();
}

function resumeRule(run: UiActionRun<StandingApprovalDto, unknown>): { rule: StandingApprovalDto } {
  const { db, env, target } = run;
  const by = resolvedByOf(db, run.bindingId);
  return db.transaction(() => {
    if (!resumeStandingApproval(db, target.id)) throw new UiActionError("unavailable", "这条规则没有暂停，或者已经撤销了");
    appendEvent(db, {
      source: "system", kind: STANDING_APPROVAL_RESUMED_KIND, entityKey: standingApprovalEntityKey(target.id), level: "record",
      payload: { id: target.id, kind: target.kind, summary: target.summary, by },
      occurredAt: env.now.toISOString(),
    });
    return { rule: standingApprovalDtoOf(getStandingApproval(db, target.id)!) };
  })();
}

const ruleForLead = (rule: StandingApprovalDto) => ({ id: rule.id, kind: rule.kind, summary: rule.summary, state: rule.state });

export const STANDING_APPROVALS_ACTIONS = {
  create: {
    target: "standing_approvals", id: "create", label: "定一条常设规则", scope: "approvals:respond",
    // 给 Fairy 权力：只有用户本人能在卡上点（AGENTS.md UI Actions）。
    permission: "user_direct", changesRules: true, external: false, irreversible: false,
    where: STANDING_APPROVALS_WHERE,
    hint: "只有用户本人能在确认卡上点「以后同类都允许」：你调用总是被拒绝。用户在会话里说「以后这类都直接做」时，"
      + "请他在那张确认卡上点，不要自己定。",
    defaultReason: "在确认卡上点了「以后同类都允许」",
    available: () => AVAILABLE,
    run: (run) => createRule(run as UiActionRun<StandingApprovalList, CreateStandingApprovalRequest>),
    forLead: (_run, result) => ({ rule: ruleForLead((result as { rule: StandingApprovalDto }).rule) }),
    detail: (run, result) => {
      const { rule, created } = result as { rule: StandingApprovalDto; created: boolean };
      return { id: rule.id, kind: rule.kind, card: (run.input as CreateStandingApprovalRequest).card, created };
    },
  },
} satisfies Record<string, UiActionDefinition<StandingApprovalList, any>>;

export const STANDING_APPROVAL_ACTIONS = {
  revoke: {
    target: "standing_approval", id: "revoke", label: "撤销常设规则", scope: "approvals:respond",
    // 撤销只收回权力：和关掉免沙箱一样，Fairy 也能撤。
    permission: "lead_allowed", changesRules: false, external: false, irreversible: false,
    where: "Fairy 动态里这条规则的记录，或者设置里的常设规则",
    hint: "撤销一条常设规则：以后同一类操作照旧发确认卡。用户在会话里说「别再自动做这个了」时用。撤销过的做不了。",
    defaultReason: "撤销了常设规则",
    available: (rule) => (rule.state === "revoked" ? unavailable("这条规则已经撤销了") : AVAILABLE),
    run: (run) => revokeRule(run as UiActionRun<StandingApprovalDto, unknown>),
    forLead: (_run, result) => ({ result: "revoked", rule: ruleForLead((result as { rule: StandingApprovalDto }).rule) }),
    detail: (run) => ({ id: (run.target as StandingApprovalDto).id }),
  },
  resume: {
    target: "standing_approval", id: "resume", label: "恢复暂停的常设规则", scope: "approvals:respond",
    // 熔断暂停以后只有用户本人能恢复（方案 3.8 节）。
    permission: "user_direct", changesRules: true, external: false, irreversible: false,
    where: "Fairy 动态里这条规则的记录，或者设置里的常设规则",
    hint: "只有用户本人能恢复被暂停的规则：你调用总是被拒绝。告诉用户这条规则为什么暂停了，请他自己决定恢复还是撤销。",
    defaultReason: "恢复了暂停的常设规则",
    available: (rule) => (rule.state === "paused" ? AVAILABLE : unavailable(rule.state === "revoked" ? "这条规则已经撤销了" : "这条规则没有暂停")),
    run: (run) => resumeRule(run as UiActionRun<StandingApprovalDto, unknown>),
    forLead: (_run, result) => ({ result: "resumed", rule: ruleForLead((result as { rule: StandingApprovalDto }).rule) }),
    detail: (run) => ({ id: (run.target as StandingApprovalDto).id }),
  },
} satisfies Record<string, UiActionDefinition<StandingApprovalDto, any>>;
