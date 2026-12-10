// 常设规则（工单 #621 方案第 3、4 节，#634 第 1 期）。store、操作层、筛查器和事件是真的。核对：
//   - 底线 F1–F10：库里插了一条覆盖它的规则，standingApprovalFor 仍然返回 floor；建规则时碰到底线也拒绝；
//   - 外部的一轮被标成「要求改规则」时，任何规则都不命中（F4）；
//   - 匹配：「程序 + 子命令」和完全相同的命令两种范围，同一个根；撤销、暂停的规则不命中；
//   - 三个操作：create 和 resume 是 user_direct，Fairy 调用总被拒绝；revoke 是 lead_allowed，Fairy 能撤；
//   - 用了规则写 standing_approval.used（authority: standing、规则编号）；
//   - 熔断：在只差一个字段的卡上连续点 2 次「不」，规则暂停，同一类操作回到发卡；点确认清零。
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import {
  STANDING_APPROVAL_CREATED_KIND, STANDING_APPROVAL_PAUSED_KIND, STANDING_APPROVAL_RESUMED_KIND, STANDING_APPROVAL_REVOKED_KIND,
  STANDING_APPROVAL_USED_KIND, STANDING_APPROVAL_VETOED_KIND, type StandingApprovalKind,
} from "@pi-lead-child/protocol";
import {
  createLoopbackBinding, getStandingApproval, insertStandingApproval, listEvents, openDb, type Db,
} from "@pi-lead-child/store";
import {
  hostCommandMatches, noteStandingCardDecision, requestRuleChangeConfirmation, runUiAction, screenHostCommand,
  STANDING_APPROVAL_FLOORS, standingApprovalFor, uiActionDefinition, useStandingApproval,
  type StandingFacts, type StandingFloorId, type UiActionServices,
} from "../src/index.js";

let db: Db;
let dataDir: string;
let home: string;
const NOW = new Date("2026-12-09T10:00:00.000Z");
const quiet = { external: false };

beforeEach(() => {
  dataDir = tempDir("plc-standing-");
  home = tempDir("plc-standing-home-");
  db = openDb(join(dataDir, "plc.db"));
});

// 认凭证路径的函数在 lead 包里；这里用一个只认 ~/.ssh 的假函数。
const screen = (command: string, cwd: string, spendsMoney = false) => screenHostCommand({
  command, cwd, allowedRoots: [join(dataDir, "lead-scratch")], dataDir, home, spendsMoney,
  credentialPathReason: (path) => (path.includes("/.ssh") ? "SSH 密钥" : null),
});

function hostFacts(command: string, options: { cwd?: string; spendsMoney?: boolean } = {}): StandingFacts {
  const cwd = options.cwd ?? home;
  const spendsMoney = options.spendsMoney ?? false;
  return { kind: "host_command", command, cwd, spendsMoney, screen: screen(command, cwd, spendsMoney), dataDir };
}

function insert(kind: StandingApprovalKind, match: Record<string, unknown>, summary = "测试规则") {
  return insertStandingApproval(db, {
    kind, match, summary, sourceCard: "rcc_testtesttest", bindingId: null, createdBy: "user via test", now: NOW,
  }).row;
}

/** 插入能覆盖这条命令的两条规则（两种范围都有）。命令不是简单命令时，按程序名和第一个参数插一条。 */
function coverHost(command: string, cwd = home) {
  const matches = hostCommandMatches(command, cwd, dataDir);
  if (matches.length) return matches.map((match) => insert("host_command", match));
  const [program, subcommand] = command.split(/\s+/);
  return [
    insert("host_command", { mode: "prefix", program, subcommand: subcommand ?? null, root: cwd }),
    insert("host_command", { mode: "exact", command, root: cwd }),
  ];
}

// 每一种能定的规则都插一条尽量宽的，给「规则的种类里没有它」的底线用。
function coverEverything() {
  insert("host_command", { mode: "prefix", program: "brew", subcommand: "upgrade", root: home });
  insert("connection_write", { connection: "notion", tool: "update_page" });
  insert("ticket_action_external", { action: "rework", sources: ["slack"], ticketId: null });
  insert("timer_request", { channel: "slack", sender: null, timerKind: "follow_up", outward: "channel", maxCostLevel: 10 });
  insert("signal_write", { source: "mail", connection: "notion", tool: "update_page" });
}

function operationFacts(type: string, action: string): StandingFacts {
  const definition = uiActionDefinition(type, action);
  if (!definition) throw new Error(`no operation ${type}.${action}`);
  return {
    kind: "operation", target: type, action,
    // 按目标算的权限和 userTurnOnly（审批、决定）：取一般的情况，不看具体的目标。
    permission: typeof definition.permission === "string" ? definition.permission : "user_only",
    changesRules: definition.changesRules, externalTurnFloor: definition.externalTurnFloor !== undefined,
    userTurnOnly: definition.userTurnOnly === true, promptSetting: Boolean(definition.promptSetting),
  };
}

const floorOf = (result: ReturnType<typeof standingApprovalFor>): StandingFloorId | null =>
  result && "floor" in result ? result.floor.id : null;

describe("the floors F1–F10: a rule that covers the operation is in the table, and the answer is still floor", () => {
  it("F1: reading a credential, and a command Fairy says spends money", () => {
    coverHost("cat .ssh/id_rsa");
    expect(floorOf(standingApprovalFor(db, hostFacts("cat .ssh/id_rsa"), quiet))).toBe("F1");
    coverHost("brew upgrade");
    expect(floorOf(standingApprovalFor(db, hostFacts("brew upgrade", { spendsMoney: true }), quiet))).toBe("F1");
    // 同一条命令不报花钱时，规则命中：底线是这条命令本身挡下的。
    expect(standingApprovalFor(db, hostFacts("brew upgrade"), quiet)).toMatchObject({ rule: { kind: "host_command" } });
  });

  it("F2: unreadable commands, privilege escalation, compound commands and interpreters", () => {
    coverHost("brew upgrade");
    for (const command of [
      "brew upgrade $(cat list.txt)", "brew upgrade; rm -rf ~/x", "brew upgrade && brew cleanup", "sudo brew upgrade",
      "bash ./upgrade.sh", "eval brew upgrade", "brew upgrade $PKG",
    ]) {
      coverHost(command);
      expect(floorOf(standingApprovalFor(db, hostFacts(command), quiet)), command).toBe("F2");
    }
  });

  it("F3: user_direct operations", () => {
    coverEverything();
    for (const [type, action] of [["host_bypass", "enable"], ["standing_approvals", "create"], ["standing_approval", "resume"], ["device", "revoke"]]) {
      expect(floorOf(standingApprovalFor(db, operationFacts(type!, action!), quiet)), `${type}.${action}`).toBe("F3");
    }
  });

  it("F4: external content asking to change the rules; and no rule matches when the turn is marked so", () => {
    coverHost("brew upgrade");
    expect(standingApprovalFor(db, hostFacts("brew upgrade"), { external: true })).toMatchObject({ rule: {} });
    expect(floorOf(standingApprovalFor(db, hostFacts("brew upgrade"), { external: true, ruleChangeRequested: true }))).toBe("F4");
    insert("connection_write", { connection: "notion", tool: "update_page" });
    expect(floorOf(standingApprovalFor(db, { kind: "connection_write", connection: "notion", tool: "update_page", destructive: false },
      { external: true, ruleChangeRequested: true }))).toBe("F4");
    coverEverything();
    expect(floorOf(standingApprovalFor(db, operationFacts("channel_subscriptions", "pin"), { external: true }))).toBe("F4");
  });

  it("F5: approving for the user, answering for the user, inserting the user's queued words, in an external turn", () => {
    coverEverything();
    expect(floorOf(standingApprovalFor(db, operationFacts("approval", "resolve"), { external: true }))).toBe("F5");
    expect(floorOf(standingApprovalFor(db, operationFacts("decision", "resolve"), { external: true }))).toBe("F5");
  });

  it("F6: ticket actions that only the user's own turn can do", () => {
    for (const action of ["widen_grant", "open_delivery_file", "confirm_criterion", "unconfirm_criterion"]) {
      insert("ticket_action_external", { action, sources: ["slack"], ticketId: null });
      expect(floorOf(standingApprovalFor(db, { kind: "ticket_action_external", action, ticketId: 7, sources: ["slack"] }, { external: true })), action)
        .toBe("F6");
    }
  });

  it("F7: settings that go into Fairy's system prompt or cap spending", () => {
    coverEverything();
    expect(floorOf(standingApprovalFor(db, operationFacts("reply_style", "update"), quiet))).toBe("F7");
    expect(floorOf(standingApprovalFor(db, operationFacts("auto_budget", "set"), quiet))).toBe("F7");
    expect(floorOf(standingApprovalFor(db, operationFacts("core_memory", "update"), quiet))).toBe("F7");
  });

  it("F8: changing Fairy's rules or abilities", () => {
    coverEverything();
    expect(floorOf(standingApprovalFor(db, { kind: "lead_tool", tool: "install_local_mcp" }, { external: true }))).toBe("F8");
    expect(floorOf(standingApprovalFor(db, { kind: "lead_tool", tool: "propose_standing_order_change" }, { external: true }))).toBe("F8");
    expect(floorOf(standingApprovalFor(db, operationFacts("skills", "install"), quiet))).toBe("F8");
  });

  it("F9: a timer that asks to change rules, that the policy refuses, or from an outside customer", () => {
    insert("timer_request", { channel: "slack", sender: "U1", timerKind: "follow_up", outward: "dm", maxCostLevel: 10 });
    for (const reason of ["rule_change", "policy_refused", "external_customer"] as const) {
      expect(floorOf(standingApprovalFor(db, { kind: "timer_request", floors: [reason] }, { external: true }))).toBe("F9");
    }
  });

  it("F10: a connection tool that declares it deletes or overwrites", () => {
    insert("connection_write", { connection: "notion", tool: "delete_page" });
    expect(floorOf(standingApprovalFor(db, { kind: "connection_write", connection: "notion", tool: "delete_page", destructive: true }, quiet)))
      .toBe("F10");
    insert("signal_write", { source: "mail", connection: "notion", tool: "delete_page" });
    expect(floorOf(standingApprovalFor(db, { kind: "signal_write", source: "mail", connection: "notion", tool: "delete_page", destructive: true }, quiet)))
      .toBe("F10");
    // 没有声明删除的同一个连接的写入，规则照常命中。
    expect(standingApprovalFor(db, { kind: "connection_write", connection: "notion", tool: "delete_page", destructive: false }, quiet))
      .toMatchObject({ rule: { kind: "connection_write" } });
  });

  it("names a reason for every floor", () => {
    expect(Object.keys(STANDING_APPROVAL_FLOORS)).toEqual(["F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10"]);
  });
});

describe("matching a host command", () => {
  it("matches the program and subcommand by default, or exactly the same command, under the same root", () => {
    const [prefix] = hostCommandMatches("brew upgrade wget", home, dataDir);
    insert("host_command", prefix!);
    expect(standingApprovalFor(db, hostFacts("brew upgrade --greedy"), quiet)).toMatchObject({ rule: {} });
    expect(standingApprovalFor(db, hostFacts("brew uninstall wget"), quiet)).toBeNull();
    expect(standingApprovalFor(db, hostFacts("brew upgrade", { cwd: dataDir }), quiet)).toBeNull();

    const exact = hostCommandMatches("launchctl list", home, dataDir)[1]!;
    insert("host_command", exact);
    expect(standingApprovalFor(db, hostFacts("launchctl list"), quiet)).toMatchObject({ rule: {} });
    expect(standingApprovalFor(db, hostFacts("launchctl list com.example.x"), quiet)).toBeNull();
  });

  it("treats every directory inside Lead's scratch dir as one root", () => {
    const scratch = join(dataDir, "lead-scratch");
    insert("host_command", hostCommandMatches("git status", join(scratch, "a"), dataDir)[0]!);
    expect(standingApprovalFor(db, hostFacts("git status", { cwd: join(scratch, "b", "c") }), quiet)).toMatchObject({ rule: {} });
  });

  it("records each use in one transaction with authority standing and the rule id", () => {
    const [rule] = coverHost("brew upgrade");
    const used = useStandingApproval(db, rule!, { command: "brew upgrade", cwd: home }, NOW);
    expect(used).toMatchObject({ id: rule!.id, use_count: 1, last_used_at: NOW.toISOString() });
    expect(listEvents(db, { kind: STANDING_APPROVAL_USED_KIND }).map((event) => event.payload)).toEqual([{
      id: rule!.id, kind: "host_command", summary: "测试规则", authority: "standing", operation: { command: "brew upgrade", cwd: home }, useCount: 1,
    }]);
  });
});

// ——— 操作层 ———

function hostCard(command: string, cwd = home, extra: Record<string, unknown> = {}) {
  return requestRuleChangeConfirmation(db, {
    confirm: {
      operation: { kind: "lead_tool", tool: "run_on_host", input: { command, cwd, timeout_seconds: 120, ...extra } },
      reason: "沙箱里做不了", why: "命令在沙箱外跑", externalContent: [],
    },
    label: "在你的 Mac 上跑一条命令（沙箱外）", name: null, where: "你的终端", now: NOW,
  }).id;
}

function services(overrides: Partial<NonNullable<UiActionServices["standingApprovals"]>> = {}): UiActionServices {
  return {
    dataDir,
    standingApprovals: {
      screenHostCommand: (input) => screen(input.command, input.cwd, input.spendsMoney),
      connectionConfirmation: (id) => (id === "cfm_writewritewrite" ? { key: "notion", label: "Notion", tool: "update_page", state: "pending" }
        : id === "cfm_deletedeletede" ? { key: "notion", label: "Notion", tool: "delete_page", state: "pending" } : null),
      isDestructiveTool: (_key, tool) => tool === "delete_page",
      ...overrides,
    },
  };
}

const userCaller = () => {
  const { binding } = createLoopbackBinding(db, { name: "Mac 网页" });
  return { kind: "user", credential: binding, source: { client: "web", deviceName: "Mac 网页", loopback: true, fromThisMachine: true } } as never;
};

function create(input: Record<string, unknown>, caller: unknown = userCaller()) {
  return runUiAction(db, {
    target: { type: "standing_approvals", id: "lead" }, action: "create", input, caller: caller as never, services: services(), now: NOW,
  });
}

describe("standing_approvals.create", () => {
  it("builds the rule from what the card stored, prefix scope by default", async () => {
    const card = hostCard("brew upgrade wget");
    const outcome = await create({ card });
    const rule = (outcome.result as { rule: { id: number } }).rule;
    expect(getStandingApproval(db, rule.id)).toMatchObject({
      kind: "host_command", source_card: card, summary: `\`brew upgrade\` 开头的命令（在 ${home} 下）`,
      match_json: JSON.stringify({ mode: "prefix", program: "brew", subcommand: "upgrade", root: home }),
    });
    expect(listEvents(db, { kind: STANDING_APPROVAL_CREATED_KIND })).toHaveLength(1);
    // 同一张卡再点一次：不写第二条。
    await create({ card });
    expect(listEvents(db, { kind: STANDING_APPROVAL_CREATED_KIND })).toHaveLength(1);
    const exact = await create({ card, scope: "exact" });
    expect((exact.result as { rule: { summary: string } }).rule.summary).toBe(`命令 \`brew upgrade wget\`（在 ${home} 下）`);
  });

  it("builds a connection write rule from a write confirmation", async () => {
    const outcome = await create({ card: "cfm_writewritewrite" });
    expect((outcome.result as { rule: unknown }).rule).toMatchObject({ kind: "connection_write", summary: "Notion 的 update_page 写入",
      match: { connection: "notion", tool: "update_page" } });
  });

  it("refuses a card that touches a floor, and writes nothing", async () => {
    for (const card of [
      hostCard("cat .ssh/id_rsa"), hostCard("brew upgrade", home, { spends_money: true }), hostCard("brew upgrade && brew cleanup"),
      hostCard("sudo brew upgrade"), "cfm_deletedeletede",
    ]) {
      await expect(create({ card }), card).rejects.toMatchObject({ code: "forbidden", message: expect.stringContaining("这一类每次都要问你") });
    }
    expect(db.prepare("SELECT COUNT(*) AS n FROM standing_approvals").get()).toEqual({ n: 0 });
  });

  it("refuses Fairy in every turn: create and resume are user_direct", async () => {
    const card = hostCard("brew upgrade");
    const rule = (await create({ card })).result as { rule: { id: number } };
    db.prepare("UPDATE standing_approvals SET paused_at = ? WHERE id = ?").run(NOW.toISOString(), rule.rule.id);
    for (const caller of [
      { kind: "lead", turnId: null },
      { kind: "lead", turnId: null, externalContent: [{ via: "message", source: "slack" }] },
    ]) {
      await expect(runUiAction(db, {
        target: { type: "standing_approvals", id: "lead" }, action: "create", input: { card }, reason: "用户说以后都直接跑",
        caller: caller as never, services: services(), now: NOW,
      })).rejects.toMatchObject({ code: "user_direct", refusal: { permission: "user_direct" } });
      await expect(runUiAction(db, {
        target: { type: "standing_approval", id: String(rule.rule.id) }, action: "resume", input: {}, reason: "恢复",
        caller: caller as never, services: services(), now: NOW,
      })).rejects.toMatchObject({ code: "user_direct", refusal: { permission: "user_direct" } });
    }
    expect(uiActionDefinition("standing_approvals", "create")?.permission).toBe("user_direct");
    expect(uiActionDefinition("standing_approval", "revoke")?.permission).toBe("lead_allowed");
    expect(uiActionDefinition("standing_approval", "resume")?.permission).toBe("user_direct");
  });
});

describe("standing_approval.revoke and resume", () => {
  it("lets Fairy revoke; a revoked rule no longer matches and the row stays", async () => {
    const rule = ((await create({ card: hostCard("brew upgrade") })).result as { rule: { id: number } }).rule;
    await runUiAction(db, {
      target: { type: "standing_approval", id: String(rule.id) }, action: "revoke", input: {}, reason: "用户说别再自动跑 brew 了",
      caller: { kind: "lead", turnId: null }, services: services(), now: NOW,
    });
    expect(getStandingApproval(db, rule.id)).toMatchObject({ revoked_at: NOW.toISOString(), revoked_by: "lead" });
    expect(standingApprovalFor(db, hostFacts("brew upgrade"), quiet)).toBeNull();
    expect(listEvents(db, { kind: STANDING_APPROVAL_REVOKED_KIND })).toHaveLength(1);
  });

  it("lets the user resume a paused rule", async () => {
    const rule = ((await create({ card: hostCard("brew upgrade") })).result as { rule: { id: number } }).rule;
    db.prepare("UPDATE standing_approvals SET paused_at = ?, consecutive_vetoes = 2 WHERE id = ?").run(NOW.toISOString(), rule.id);
    expect(standingApprovalFor(db, hostFacts("brew upgrade"), quiet)).toBeNull();
    await runUiAction(db, {
      target: { type: "standing_approval", id: String(rule.id) }, action: "resume", input: {}, caller: userCaller(), services: services(), now: NOW,
    });
    expect(getStandingApproval(db, rule.id)).toMatchObject({ paused_at: null, consecutive_vetoes: 0 });
    expect(standingApprovalFor(db, hostFacts("brew upgrade"), quiet)).toMatchObject({ rule: { id: rule.id } });
    expect(listEvents(db, { kind: STANDING_APPROVAL_RESUMED_KIND })).toHaveLength(1);
  });
});

describe("the breaker for one rule", () => {
  it("pauses after two declines in a row on cards that differ in one field, and the same kind goes back to a card", async () => {
    const rule = ((await create({ card: hostCard("brew upgrade") })).result as { rule: { id: number } }).rule;
    const resolve = (card: string, decision: "confirm" | "decline") => runUiAction(db, {
      target: { type: "rule_change", id: card }, action: "resolve", input: { decision }, caller: userCaller(), services: services(), now: NOW,
    });

    await resolve(hostCard("brew uninstall wget"), "decline");
    expect(getStandingApproval(db, rule.id)).toMatchObject({ consecutive_vetoes: 1, paused_at: null });
    // 在只差一个字段的卡上点了确认：清零，不算连续（确认会真的跑命令，这里直接记决定）。
    noteStandingCardDecision(db, hostFacts("brew info wget"), "confirm", "test", NOW);
    expect(getStandingApproval(db, rule.id)!.consecutive_vetoes).toBe(0);

    await resolve(hostCard("brew uninstall git"), "decline");
    await resolve(hostCard("brew reinstall git"), "decline");
    expect(getStandingApproval(db, rule.id)).toMatchObject({ consecutive_vetoes: 2, paused_at: expect.any(String) });
    expect(listEvents(db, { kind: STANDING_APPROVAL_VETOED_KIND })).toHaveLength(3);
    expect(listEvents(db, { kind: STANDING_APPROVAL_PAUSED_KIND })).toHaveLength(1);
    expect(standingApprovalFor(db, hostFacts("brew upgrade"), quiet)).toBeNull();
  });

  it("does not count a card of another program, and counts connection write declines on the same connection", () => {
    const rule = insert("connection_write", { connection: "notion", tool: "update_page" });
    noteStandingCardDecision(db, hostFacts("git push"), "decline", "test", NOW);
    noteStandingCardDecision(db, { kind: "connection_write", connection: "jira", tool: "create_issue", destructive: false }, "decline", "test", NOW);
    expect(getStandingApproval(db, rule.id)!.consecutive_vetoes).toBe(0);
    noteStandingCardDecision(db, { kind: "connection_write", connection: "notion", tool: "create_page", destructive: false }, "decline", "test", NOW);
    noteStandingCardDecision(db, { kind: "connection_write", connection: "notion", tool: "move_page", destructive: false }, "decline", "test", NOW);
    expect(getStandingApproval(db, rule.id)).toMatchObject({ consecutive_vetoes: 2, paused_at: expect.any(String) });
    expect(standingApprovalFor(db, { kind: "connection_write", connection: "notion", tool: "update_page", destructive: false }, quiet)).toBeNull();
  });
});
