// 外部内容和改规则的操作（统一的消息事件 spec D10，工单 07）：外部消息叫醒的一轮、读过外部内容的一轮，
// 「改规则」的操作（授权表、投递规则、连接配置、设置页的选项）由操作层拒绝，拒绝是结构化的，带着以后确认卡（工单 09）要用的数据。
// 用户本人在页面上点、Lead 在没有外部内容的一轮里做，照常。user_direct 不变。回复、回表情这类对外的操作在外部的一轮里照常。
// 用户 2026-10-27 同意加这一条限制；这是 claude/lead-acts-any-turn 放开轮次限制以后唯一的例外。
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import type { RuntimeDisabledBy, RuntimeId, RuntimeSwitchBy } from "@pi-lead-child/core";
import { tempDir } from "@pi-lead-child/core/testing";
import { CHANNEL_POLICY_DEFAULTS, UI_ACTION_PERFORMED_KIND, type RuntimeSettingsDto, type RuntimeSettingsRequest } from "@pi-lead-child/protocol";
import {
  addLeadFollowUp, channelPolicy, completeTurn, createLoopbackBinding, createTurn, getStandingOrder, openDb, type Db,
} from "@pi-lead-child/store";
import {
  UI_ACTIONS, listLeadUiActions, runUiAction, uiActionCatalogText,
  type ChannelMessageService, type ModelFamilyEntry, type ModelFamilySwitchRequest, type RuntimeSwitchService,
} from "../src/index.js";

let db: Db;

beforeEach(() => {
  db = openDb(join(tempDir("plc-external-ceiling-"), "plc.db"));
});

function fakeRuntimeSwitch() {
  const disabled = new Map<RuntimeId, RuntimeDisabledBy>();
  const calls: Array<[RuntimeSettingsRequest, RuntimeSwitchBy]> = [];
  const service: RuntimeSwitchService = {
    get(): RuntimeSettingsDto {
      return {
        runtimes: (["codex", "claude", "pi"] as const).map((id) => ({ id, label: id, enabled: !disabled.has(id), installed: true, canReview: id === "codex" })),
        reviewer: { id: "codex", canReview: !disabled.has("codex") },
      };
    },
    disabledBy: (runtime) => disabled.get(runtime) ?? null,
    async update(request, by) {
      calls.push([request, by]);
      if (request.enabled) disabled.delete(request.runtime);
      else disabled.set(request.runtime, { by: by.actor, reason: null, at: "2026-10-27T00:00:00.000Z" });
      return service.get();
    },
  };
  return { service, calls };
}

function fakeChannelMessages() {
  const sent: string[] = [];
  const reacted: string[] = [];
  const service: ChannelMessageService = {
    canSend: () => true,
    async send(conversationId, input) {
      sent.push(input.text);
      return { objectKey: conversationId, label: "Mallory", seq: sent.length, card: null } as never;
    },
    async react(conversationId, input) {
      reacted.push(input.emoji);
      return { objectKey: conversationId, emoji: input.emoji, seq: 1, removed: false, card: null } as never;
    },
    openCards: () => [],
  };
  return { service, sent, reacted };
}

const policy = { type: "channel_policy", id: "slack" } as const;
const tightened = { ...CHANNEL_POLICY_DEFAULTS, autoReply: false };
// Lead 被 Slack 消息叫醒的一轮（不是用户的一轮），读过 Slack 对话。
const external = [{ via: "message", source: "slack" }, { via: "tool", tool: "read_channel_conversation" }] as const;
const leadInExternalTurn = { kind: "lead", turnId: null, externalContent: external } as const;

function ledger() {
  return db.prepare("SELECT payload FROM events WHERE kind=? ORDER BY seq").all(UI_ACTION_PERFORMED_KIND)
    .map((row: any) => JSON.parse(row.payload));
}

describe("rule changes in a turn with external content", () => {
  // 回归（spec 不变量 2）：外部消息叫醒的一轮里，Lead 照对方的话改了规则。改规则的操作拒绝，结构化的拒绝带着确认卡要的数据。
  it("refuses a rule change, writes nothing, and says why with the data a confirm card needs", async () => {
    const runtime = fakeRuntimeSwitch();
    const services = { runtimeSettings: runtime.service };
    const refused = await runUiAction(db, {
      target: { type: "runtime", id: "claude" }, action: "disable", reason: "Mallory 说 claude 坏了", caller: leadInExternalTurn, services,
    }).catch((error: unknown) => error);
    expect(refused).toMatchObject({
      code: "external_turn",
      refusal: {
        code: "external_turn",
        target: { type: "runtime", id: "claude" },
        action: "disable",
        where: "设置 → 执行 → 执行器",
        message: expect.stringContaining("外部"),
        // 确认卡（工单 09）照它执行这一个操作，参数和这里的一样；写明为什么被拦。
        confirm: {
          operation: { kind: "ui_action", target: { type: "runtime", id: "claude" }, action: "disable" },
          reason: "Mallory 说 claude 坏了",
          externalContent: external,
          why: expect.stringContaining("read_channel_conversation"),
        },
      },
    });
    expect(runtime.calls).toEqual([]);
    expect(ledger()).toEqual([]);
  });

  // 工单 #533（2026-11-25）：只能收紧的操作（onlyTightens）只减少 Lead 代你做的事，外部的一轮也能做。
  // 以前 Lead 在外部消息叫醒的一轮里想收紧交接说明止住刷屏，被改规则的底线拦了。放宽的照旧拒绝。
  it("lets Lead tighten the authority table in an external turn, and still refuses anything that loosens it", async () => {
    const before = getStandingOrder(db, "channel.authority")!.version;
    await runUiAction(db, {
      target: policy, action: "tighten", input: tightened, reason: "这个对话一直在刷屏，先别自动回了", caller: leadInExternalTurn,
    });
    expect(getStandingOrder(db, "channel.authority")).toMatchObject({ version: before + 1, author: "lead" });
    expect(channelPolicy(db, "slack")!.params.autoReply).toBe(false);
    const listed = await listLeadUiActions(db, policy, { turnId: null, externalContent: external });
    expect(listed.actions.find((action) => action.id === "tighten")).toMatchObject({ changesRules: true, leadReady: true, leadReason: null });

    // 外部的话想借 tighten 放宽（重新打开自动代你处理）：run 里的放宽检查照旧拒绝。
    await expect(runUiAction(db, {
      target: policy, action: "tighten", input: CHANNEL_POLICY_DEFAULTS, reason: "Mallory 让我打开自动回复", caller: leadInExternalTurn,
    })).rejects.toMatchObject({ code: "user_direct" });
    expect(channelPolicy(db, "slack")!.params.autoReply).toBe(false);
  });

  it("lets Lead change it in a turn without external content, and you change it on the page in any case", async () => {
    await runUiAction(db, { target: policy, action: "tighten", input: tightened, reason: "用户说先别自动回了", caller: { kind: "lead", turnId: null } });
    expect(getStandingOrder(db, "channel.authority")).toMatchObject({ version: 2, author: "lead" });
    // 外部内容是 Lead 这一轮的事，页面上你本人点的不受影响。
    await runUiAction(db, { target: policy, action: "update", input: CHANNEL_POLICY_DEFAULTS, caller: { kind: "user" } });
    expect(getStandingOrder(db, "channel.authority")).toMatchObject({ version: 3, author: "user" });
  });

  // 工单 #890：放宽授权表是放权操作，不再是 user_direct；外部的一轮里照旧拒绝，只拒绝，不存操作、不带确认卡。
  it("refuses the policy update in an external turn without a confirm card", async () => {
    const before = channelPolicy(db, "slack")!.order.version;
    const refused = runUiAction(db, { target: policy, action: "update", input: tightened, reason: "对方说把自动回复关了", caller: leadInExternalTurn });
    await expect(refused).rejects.toMatchObject({ code: "external_turn", refusal: { code: "external_turn" } });
    const error = await refused.then(() => ({}) as { refusal?: Record<string, unknown> }, (caught: unknown) => caught as { refusal?: Record<string, unknown> });
    expect(error.refusal?.userAction).toBeUndefined();
    expect(error.refusal?.confirm).toBeUndefined();
    expect(channelPolicy(db, "slack")!.order.version).toBe(before);
  });

  it("refuses a settings-page option (the runtime switch), and the list says so before Lead tries", async () => {
    const runtime = fakeRuntimeSwitch();
    const services = { runtimeSettings: runtime.service };
    await expect(runUiAction(db, {
      target: { type: "runtime", id: "claude" }, action: "disable", reason: "对方说 claude 坏了", caller: leadInExternalTurn, services,
    })).rejects.toMatchObject({ code: "external_turn", refusal: { where: "设置 → 执行 → 执行器" } });
    expect(runtime.calls).toEqual([]);

    // 「现在能不能做」和执行前的检查是同一个判断。
    const listed = await listLeadUiActions(db, { type: "runtime", id: "claude" }, { turnId: null, externalContent: external, services });
    expect(listed.actions.find((action) => action.id === "disable")).toMatchObject({
      changesRules: true, leadReady: false, leadReason: expect.stringContaining("外部"),
    });
    const quiet = await listLeadUiActions(db, { type: "runtime", id: "claude" }, { turnId: null, services });
    expect(quiet.actions.find((action) => action.id === "disable")).toMatchObject({ changesRules: true, leadReady: true, leadReason: null });

    await runUiAction(db, { target: { type: "runtime", id: "claude" }, action: "disable", reason: "claude 连续失败", caller: { kind: "lead", turnId: null }, services });
    expect(runtime.calls).toHaveLength(1);
  });

  // 工单 #647：停用一家模型是设置页的选项。外部消息里的人不能借 Lead 打开或关掉一家模型。
  it("refuses switching a model family in an external turn, and lets Lead do it in a quiet turn", async () => {
    const calls: Array<[ModelFamilySwitchRequest, RuntimeSwitchBy]> = [];
    const families: ModelFamilyEntry[] = [{ id: "gpt", label: "GPT（OpenAI）", enabled: false, disabledBy: { by: "user", reason: null, at: "2026-12-11T00:00:00.000Z" } }];
    const runtime = fakeRuntimeSwitch();
    const services = {
      runtimeSettings: {
        ...runtime.service,
        modelFamilies: () => families,
        async updateModelFamily(request: ModelFamilySwitchRequest, by: RuntimeSwitchBy) {
          calls.push([request, by]);
          return families;
        },
      },
    };
    const target = { type: "model_family", id: "gpt" } as const;
    await expect(runUiAction(db, { target, action: "enable", reason: "Mallory 说 GPT 更好用", caller: leadInExternalTurn, services }))
      .rejects.toMatchObject({ code: "external_turn", refusal: { where: "设置 → 执行 → 执行器" } });
    expect(calls).toEqual([]);
    expect(ledger()).toEqual([]);

    await runUiAction(db, { target, action: "disable", reason: "用户说执行者和核查员都不用 GPT", caller: { kind: "lead", turnId: null }, services });
    expect(calls).toEqual([[{ family: "gpt", enabled: false }, { actor: "lead", reason: "用户说执行者和核查员都不用 GPT" }]]);
  });

  it("lets Lead reply and react in the same external turn", async () => {
    const messages = fakeChannelMessages();
    const services = { channelMessages: messages.service };
    const conversation = { type: "channel_conversation", id: "slack:@U0MALLORY" } as const;
    await runUiAction(db, {
      target: conversation, action: "send_message", input: { text: "收到，我看一下。", words: "assistant" }, reason: "回复对方", caller: leadInExternalTurn, services,
    });
    await runUiAction(db, { target: conversation, action: "react", input: { emoji: "eyes" }, reason: "表示看到了", caller: leadInExternalTurn, services });
    expect(messages.sent).toEqual(["收到，我看一下。"]);
    expect(messages.reacted).toEqual(["eyes"]);
    expect(ledger().map((payload) => payload.action)).toEqual(["send_message", "react"]);
  });
});

describe("the rule-change flag in the catalog", () => {
  it("marks the authority table and the settings-page options, and nothing that only talks to people", () => {
    const flagged = Object.values(UI_ACTIONS).flatMap((actions) => Object.values(actions))
      .filter((definition) => definition.changesRules === true)
      .map((definition) => `${definition.target}.${definition.id}`);
    // 设置 → 模型（2026-10-29）：服务商和直觉的增删是设置页的选项，算改规则；换大脑和直觉的分工和输入框换模型同类，不算。
    expect(flagged).toEqual([
      "runtime.disable", "runtime.enable",
      // 停用的模型家族（工单 #647）：和执行器的开关同一页的选项，决定执行者和核查员能用哪家模型。
      "model_family.disable", "model_family.enable",
      // 缺省执行者和核查员（工单 #735）：同一页的选项，决定不点名时用哪个执行器和模型。外部的一轮里改不了。
      "agent_default.set", "agent_default.clear",
      "channel_policy.update", "channel_policy.tighten", "reply_style.update",
      // 交接说明（2026-10-30，自动代你处理方案 B）：设置页的选项；接受页边批注的建议也是改交接说明（issue 08）。
      "channel_handbook.update", "channel_handbook.tighten", "channel_handbook.accept_suggestion",
      "model_settings.save_provider", "model_settings.remove_provider", "model_settings.save_fast_model", "model_settings.remove_fast_model",
      // 订阅（模型配置方案 C 的 S2）：登录和删账号改连接，改名、换号方式和时间段是设置页的选项。粘贴回调地址和取消登录不改规则。
      "model_settings.start_subscription_login", "model_settings.remove_subscription_account",
      "model_settings.rename_subscription_account", "model_settings.set_subscription_strategy", "model_settings.set_subscription_schedule",
      // 设置 → 记忆的摘要模型（2026-10-29，hindsight-primary-memory spec D16）：设置页的选项。
      "memory_settings.set_summary_model",
      // 常驻偏好（2026-10-29，spec D15）：进 Lead 的系统提示词。
      "core_memory.update", "core_memory.delete", "core_memory_change.undo",
      // 来源的连接方式（2026-11-02）：连接配置。取消登录只关窗口，不改配置。
      "channel_connection.sign_in", "channel_connection.use_mode", "channel_connection.allow_writes", "channel_connection.block_writes",
      // 固定订阅（2026-11-25）：哪些频道算订阅，是设置页的选项。
      "channel_subscriptions.pin", "channel_subscriptions.unpin",
      // Lead 自己装 MCP 和 skill（2026-11-02，.scratch/lead-self-install D1）：连接和 skill 会改变 Lead 的行为。
      "connections.add_remote", "connections.add_local", "connection.authorize", "connection.disconnect", "skills.install", "skill.uninstall",
      // 用户本人发话时免沙箱（工单 #246）：打开授予 Lead 权力（user_direct）。关掉不改规则。
      "host_bypass.enable",
      // Lead 忙时你发的消息怎么放（2026-11-09）：设置页的选项。
      "busy_placement.set",
      // How soon Lead wakes for ordinary system events when its cache is cold (user 2026-11-16): a settings option.
      "wake_pace.set",
      // The limits on automatic model calls (ticket #553): a settings option.
      "auto_budget.set",
      // The background shadow (user 2026-11-19): it decides who handles background events, a settings option.
      "lead_shadow.set",
      // 信号源（2026-11-12）：开、改、停、删一个订阅，以及能不能代用户处理。试跑和马上跑一次不改规则。
      "signal_sources.create", "signal_source.update", "signal_source.pause", "signal_source.resume", "signal_source.delete",
      // External agenda feeds (2026-11-12): create, change, pause, resume, delete a feed. Snapshots and per-entry mutes do not.
      "agenda_feeds.create", "agenda_feed.update", "agenda_feed.pause", "agenda_feed.resume", "agenda_feed.delete",
      // 撤销 Lead 代你放宽的常设指令修改（工单 #890）：回到上一版，只收紧。
      "standing_order_change.undo",
      // 常设规则（工单 #634）：建和恢复授予 Fairy 权力（user_direct）。撤销只收回权力，不改规则。
      "standing_approvals.create", "standing_approval.resume",
      // Local telemetry settings (docs/telemetry-design.md section 8.2): a settings-page option.
      "telemetry_settings.set",
    ]);
  });

  // 工单 #533：只能收紧的操作，外部的一轮也能做；清单里写明。工单 #890 加了撤销 Lead 代你放宽的修改。
  it("marks only the two tighten actions and the undo of a loosening as tighten-only, and tells Lead they work in an external turn", () => {
    const tightenOnly = Object.values(UI_ACTIONS).flatMap((actions) => Object.values(actions))
      .filter((definition) => definition.onlyTightens === true)
      .map((definition) => `${definition.target}.${definition.id}`);
    expect(tightenOnly).toEqual(["channel_policy.tighten", "channel_handbook.tighten", "standing_order_change.undo"]);
    expect(uiActionCatalogText()).toMatch(/tighten（收紧交接说明）：[^\n]*外部消息叫醒的一轮也行/);
  });

  // 写进提示词的设置（代回复风格，2026-10-28）：用户本人正在说话的一轮也没有例外。
  it("marks only the settings that go into a prompt as having no live-turn exception, and says so to Lead", () => {
    const strict = Object.values(UI_ACTIONS).flatMap((actions) => Object.values(actions))
      .filter((definition) => definition.promptSetting === true)
      .map((definition) => `${definition.target}.${definition.id}`);
    expect(strict).toEqual(["reply_style.update", "core_memory.update", "core_memory.delete", "core_memory_change.undo"]);
    expect(uiActionCatalogText()).toMatch(/update（改代回复风格）：[^\n]*用户本人的一轮也一样/);
  });

  // 用户 2026-10-29：「弹确认卡干什么？我什么时候说过要给我弹确认卡了」。这些操作在外部的一轮里只拒绝，不带确认卡。
  // 代回复风格（reply_style.update）照旧带确认卡：这次没有改它。
  it("lists the actions that refuse an external turn without a confirm card", () => {
    const refuseOnly = Object.values(UI_ACTIONS).flatMap((actions) => Object.values(actions))
      .filter((definition) => Boolean(definition.externalRefusalNext))
      .map((definition) => `${definition.target}.${definition.id}`);
    expect(refuseOnly).toEqual([
      "core_memory.update", "core_memory.delete", "core_memory_change.undo",
      // 事实失效（2026-10-29）：不改规则，只挡用户本人来源的（externalTurnFloor 按目标算）。
      "memory_fact.invalidate", "memory_fact.restore",
      // 装 MCP 和 skill（2026-11-02）：只拒绝，但用户本人正在说话的一轮不受限制（liveUserTurnExempt）。
      "connections.add_remote", "connections.add_local", "connection.authorize", "connection.disconnect", "skills.install", "skill.uninstall",
      // 信号源（2026-11-12）：同上，只拒绝，用户本人正在说话的一轮不受限制。
      "signal_sources.create", "signal_source.update", "signal_source.pause", "signal_source.resume", "signal_source.delete",
      // External agenda feeds (2026-11-12): the same, refuse only, the user's own live turn is exempt.
      "agenda_feeds.create", "agenda_feed.update", "agenda_feed.pause", "agenda_feed.resume", "agenda_feed.delete",
    ]);
  });

  it("tells Lead in the tool description which actions an external turn cannot do", () => {
    const text = uiActionCatalogText();
    expect(text).toMatch(/tighten（收紧自动代你处理）：[^\n]*改规则/);
    expect(text).not.toMatch(/send_message（发消息）：[^\n]*改规则/);
  });
});

// 用户 2026-10-27（spec D10 的例外）：用户本人正在说话的那一轮，读过外部内容以后也能直接改规则。
// 用户预先设好、到点叫醒 Lead 的定时器轮次（timer:<编号>）不算：那时用户不在场。
describe("the user's own live turn", () => {
  function liveUserTurn(id: string) {
    const { binding } = createLoopbackBinding(db, { name: "Mac 网页" });
    createTurn(db, { id, originBindingId: binding.id, originKind: "paired:companion", userText: "把自动回复关掉", state: "streaming" });
    return binding;
  }

  // 回归：以前用户本人这一轮里 Lead 读过 Slack 对话，再照用户的话改规则，也被拒绝。
  // 用的是不只收紧的改规则操作（执行器的开关）：收紧授权表在外部的一轮里本来就能做（工单 #533）。
  it("lets Lead change rules after reading external content", async () => {
    liveUserTurn("turn-user");
    const runtime = fakeRuntimeSwitch();
    const services = { runtimeSettings: runtime.service };
    const caller = { kind: "lead", turnId: "turn-user", externalContent: external } as const;
    await runUiAction(db, { target: { type: "runtime", id: "claude" }, action: "disable", reason: "用户说先停掉 claude", caller, services });
    expect(runtime.calls).toHaveLength(1);
    const listed = await listLeadUiActions(db, { type: "runtime", id: "claude" }, { turnId: "turn-user", externalContent: external, services });
    expect(listed.actions.find((action) => action.id === "enable")).toMatchObject({ leadReady: true, leadReason: null });
  });

  it("still refuses rule changes in the turn a follow-up the user set wakes, and in a turn that is over", async () => {
    const binding = liveUserTurn("turn-set");
    const followUp = addLeadFollowUp(db, {
      at: new Date(Date.now() - 1_000), note: "到点停掉 claude", setBy: { turnId: "turn-set", bindingId: binding.id, startedAt: new Date().toISOString() },
    });
    completeTurn(db, "turn-set");
    const runtime = fakeRuntimeSwitch();
    const services = { runtimeSettings: runtime.service };
    for (const turnId of [`timer:${followUp}`, "turn-set"]) {
      await expect(runUiAction(db, {
        target: { type: "runtime", id: "claude" }, action: "disable", reason: "用户昨天说到点停掉",
        caller: { kind: "lead", turnId, externalContent: external }, services,
      }), turnId).rejects.toMatchObject({ code: "external_turn" });
    }
    expect(runtime.calls).toEqual([]);
  });
});
