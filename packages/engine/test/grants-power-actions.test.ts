// 授予 Lead 权力、放宽规则的操作（grantsPower，工单 #890）。用户 2026-12-24：「设置页里我能操作的，Lead 都要能操作；
// 我在自己这一轮明确说了就是授权」。
//   - 用户本人正在说话的一轮里，Lead 能代他放宽交接说明：新版本作者 lead、档位 on_behalf，账本记成代用户做，
//     「Lead 动态」里常设指令改了的那张卡带撤销，撤销回到上一版。
//   - 用户设的跟进到点的一轮、外部消息叫醒的一轮、没有用户这一轮时都拒绝，不发确认卡。
//   - 带密钥的操作照旧 user_direct：用户本人这一轮里也拒绝。
//   - list_actions 的 lead、leadReady 和 perform_action 的实际判定一致。
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { CHANNEL_HANDBOOK_DEFAULTS, UI_ACTION_PERFORMED_KIND, type ChannelHandbook } from "@pi-lead-child/protocol";
import {
  addLeadFollowUp, channelHandbook, completeTurn, createLoopbackBinding, createTurn, getEvent, getStandingOrder,
  listStandingOrderVersions, openDb, STANDING_ORDER_CHANGED_KIND, type Db,
} from "@pi-lead-child/store";
import {
  leadActivityCardAction, listLeadUiActions, runUiAction, UI_ACTIONS, uiActionCatalogText,
  type ChannelConnectionService, type ChannelConnectionState, type UiActionServices,
} from "../src/index.js";
import { standingFloorOf } from "../src/standing-approvals/index.js";

let db: Db;

beforeEach(() => {
  db = openDb(join(tempDir("plc-grants-power-"), "plc.db"));
});

afterEach(() => {
  db.close();
});

const handbook = { type: "channel_handbook", id: "handbook" } as const;
const withMode = (id: string, mode: ChannelHandbook["situations"][number]["mode"]): ChannelHandbook => ({
  ...CHANNEL_HANDBOOK_DEFAULTS,
  situations: CHANNEL_HANDBOOK_DEFAULTS.situations.map((item) => (item.id === id ? { ...item, mode } : item)),
});
// 一次放宽：「请我修东西」从缺省改成直接处理（和用户 12-24 要的「直接判断处理」同一类）。
const loosened = withMode("work_build", "auto");
const external = [{ via: "message", source: "slack" }, { via: "tool", tool: "read_channel_conversation" }] as const;

// 用户本人正在说话的一轮（Companion 发来的消息）。
function liveUserTurn(id: string) {
  const { binding } = createLoopbackBinding(db, { name: "Mac 网页" });
  createTurn(db, { id, originBindingId: binding.id, originKind: "paired:companion", userText: "同事请勾发版预检这类，直接判断处理", state: "streaming" });
  return binding;
}

// 用户在自己的一轮里设的跟进，到点叫醒的一轮（timer:<编号>）。凭证有效，但用户不在场。
function timerTurn(): string {
  const binding = liveUserTurn("turn-set");
  const followUp = addLeadFollowUp(db, {
    at: new Date(Date.now() - 1_000), note: "到点放宽交接说明",
    setBy: { turnId: "turn-set", bindingId: binding.id, startedAt: new Date().toISOString() },
  });
  completeTurn(db, "turn-set");
  return `timer:${followUp}`;
}

function ledger() {
  return db.prepare("SELECT payload, level FROM events WHERE kind=? ORDER BY seq").all(UI_ACTION_PERFORMED_KIND)
    .map((row: any) => ({ ...JSON.parse(row.payload), level: row.level }));
}

function latestEvent(kind: string) {
  const row = db.prepare("SELECT seq FROM events WHERE kind=? ORDER BY seq DESC LIMIT 1").get(kind) as { seq: number } | undefined;
  return row ? getEvent(db, row.seq)! : null;
}

async function leadView(turnId: string | null, externalContent: typeof external | null = null) {
  const listed = await listLeadUiActions(db, handbook, { turnId, externalContent });
  return listed.actions.find((action) => action.id === "update")!;
}

describe("the inventory", () => {
  // 盘点（工单 #890 验收标准 1）：哪些操作改成放权档，哪些照旧只有用户本人能做。
  it("marks exactly the operations that grant Lead power, and keeps the secret and confirmation ones user_direct", () => {
    const all = Object.values(UI_ACTIONS).flatMap((actions) => Object.values(actions));
    const grants = all.filter((definition) => definition.grantsPower === true).map((definition) => `${definition.target}.${definition.id}`);
    expect(grants).toEqual(["channel_policy.update", "channel_handbook.update", "channel_connection.allow_writes"]);
    for (const definition of all.filter((item) => item.grantsPower)) expect(definition.permission).toBe("user_only");
    const direct = all.filter((definition) => definition.permission === "user_direct").map((definition) => `${definition.target}.${definition.id}`);
    expect(direct).toEqual(expect.arrayContaining([
      "model_settings.save_provider", "model_settings.save_fast_model", "model_settings.remove_provider", "model_settings.remove_fast_model",
      "model_settings.start_subscription_login", "model_settings.submit_subscription_login_code",
      "channel_connection.sign_in", "host_bypass.enable", "standing_approvals.create", "standing_approval.resume",
      "rule_change.resolve", "timer_request.resolve", "device.revoke", "follow_up.cancel",
    ]));
    expect(direct).not.toContain("channel_handbook.update");
    expect(direct).not.toContain("channel_policy.update");
  });

  it("tells Lead in the catalog that only the user's own live turn counts, and that no confirm card comes", () => {
    const text = uiActionCatalogText(["channel_handbook"]);
    expect(text).toMatch(/update（改交接说明）：授予你权力或放宽规则：只有用户本人正在说话的这一轮[^\n]*被拒时不发确认卡/);
  });

  it("can never become a standing approval rule", () => {
    expect(standingFloorOf({
      kind: "operation", target: "channel_handbook", action: "update", permission: "user_only",
      changesRules: true, externalTurnFloor: false, userTurnOnly: false, grantsPower: true,
    }, { external: false })).toMatchObject({ id: "F3" });
  });
});

describe("the user's own live turn", () => {
  it("lets Lead loosen the handbook for the user, records it as done for the user, and offers undo in the Lead activity", async () => {
    liveUserTurn("turn-user");
    expect(await leadView("turn-user")).toMatchObject({ lead: "user_turn", leadReady: true, leadReason: null, permission: "user_only" });

    const outcome = await runUiAction(db, {
      target: handbook, action: "update", input: loosened, reason: "用户说同事请勾发版预检这类直接判断处理",
      caller: { kind: "lead", turnId: "turn-user" },
    });
    expect(outcome).toMatchObject({ authority: "on_behalf", by: { actor: "lead", onBehalfOf: { actor: "user", sourceTurnId: "turn-user" } } });
    expect(getStandingOrder(db, "channel.handbook")).toMatchObject({
      version: 2, author: "lead", approvedBy: "user via conversation turn turn-user",
    });
    expect(channelHandbook(db)!.handbook.situations.find((item) => item.id === "work_build")!.mode).toBe("auto");
    expect(ledger().at(-1)).toMatchObject({
      target: handbook, action: "update", actor: "lead", authority: "on_behalf", onBehalfOf: "user", sourceTurnId: "turn-user",
    });

    // 「Lead 动态」：常设指令改了的那张卡，档位 on_behalf，带撤销。
    const changed = latestEvent(STANDING_ORDER_CHANGED_KIND)!;
    expect(changed.payload).toMatchObject({ orderId: "channel.handbook", version: 2, tier: "on_behalf", author: "lead" });
    const undo = leadActivityCardAction(db, changed);
    expect(undo).toEqual({ target: { type: "standing_order_change", id: "channel.handbook@v2" }, action: "undo", label: "Undo" });

    // 用户点撤销：回到上一版，按钮消失。
    await runUiAction(db, { target: undo!.target as { type: "standing_order_change"; id: string }, action: "undo", caller: { kind: "user" } });
    expect(getStandingOrder(db, "channel.handbook")).toMatchObject({ version: 3, author: "user" });
    expect(channelHandbook(db)!.handbook.situations.find((item) => item.id === "work_build")!.mode)
      .toBe(CHANNEL_HANDBOOK_DEFAULTS.situations.find((item) => item.id === "work_build")!.mode);
    expect(leadActivityCardAction(db, changed)).toBeNull();
  });

  it("lets Lead undo its own loosening too, because going back is tighter", async () => {
    liveUserTurn("turn-user");
    await runUiAction(db, { target: handbook, action: "update", input: loosened, reason: "用户说直接处理", caller: { kind: "lead", turnId: "turn-user" } });
    await runUiAction(db, {
      target: { type: "standing_order_change", id: "channel.handbook@v2" }, action: "undo", reason: "用户说刚才那个改回去",
      caller: { kind: "lead", turnId: null },
    });
    expect(getStandingOrder(db, "channel.handbook")).toMatchObject({ version: 3, author: "lead" });
    expect(listStandingOrderVersions(db, "channel.handbook")).toHaveLength(3);
  });

  it("is still the user's turn after Lead read external content in it", async () => {
    liveUserTurn("turn-user");
    expect(await leadView("turn-user", external)).toMatchObject({ lead: "user_turn", leadReady: true });
    await runUiAction(db, {
      target: handbook, action: "update", input: loosened, reason: "用户看了 Slack 里同事的请求后说直接处理",
      caller: { kind: "lead", turnId: "turn-user", externalContent: external },
    });
    expect(getStandingOrder(db, "channel.handbook")!.version).toBe(2);
  });

  it("does not offer undo for a change the user made himself", async () => {
    await runUiAction(db, { target: handbook, action: "update", input: loosened, caller: { kind: "user" } });
    expect(leadActivityCardAction(db, latestEvent(STANDING_ORDER_CHANGED_KIND)!)).toBeNull();
  });
});

describe("other turns", () => {
  // 每一种都和 list_actions 一致：列出的 leadReady=false，执行时被拒，什么都不写。
  it("refuses the turn a follow-up the user set wakes, though its credential is valid", async () => {
    const turnId = timerTurn();
    const view = await leadView(turnId);
    expect(view).toMatchObject({ lead: "user_turn", leadReady: false, leadReason: expect.stringContaining("跟进到点") });
    await expect(runUiAction(db, { target: handbook, action: "update", input: loosened, reason: "用户昨天说到点放宽", caller: { kind: "lead", turnId } }))
      .rejects.toMatchObject({ code: "needs_user_turn", message: expect.stringContaining("跟进到点"), refusal: { code: "needs_user_turn" } });
    expect(listStandingOrderVersions(db, "channel.handbook")).toHaveLength(1);
  });

  it("refuses a turn an external message woke, without a confirm card", async () => {
    const view = await leadView(null, external);
    expect(view).toMatchObject({ lead: "external_turn", leadReady: false });
    const refused = runUiAction(db, {
      target: handbook, action: "update", input: loosened, reason: "对方说以后这类直接处理", caller: { kind: "lead", turnId: null, externalContent: external },
    });
    await expect(refused).rejects.toMatchObject({ code: "external_turn" });
    const error = await refused.then(() => ({}) as { refusal?: Record<string, unknown> }, (caught: unknown) => caught as { refusal?: Record<string, unknown> });
    expect(error.refusal?.userAction).toBeUndefined();
    expect(error.refusal?.confirm).toBeUndefined();
    expect(listStandingOrderVersions(db, "channel.handbook")).toHaveLength(1);
  });

  it("refuses Lead's own judgment when no user turn is going on", async () => {
    expect(await leadView(null)).toMatchObject({ lead: "user_turn", leadReady: false });
    await expect(runUiAction(db, { target: handbook, action: "update", input: loosened, reason: "我觉得该放宽", caller: { kind: "lead", turnId: null } }))
      .rejects.toMatchObject({ code: "needs_user_turn" });
    // 只收紧的照旧在哪一轮都能做。
    await runUiAction(db, { target: handbook, action: "tighten", input: withMode("work_review", "review"), reason: "用户说 review 先给他看", caller: { kind: "lead", turnId: null } });
    expect(getStandingOrder(db, "channel.handbook")!.version).toBe(2);
  });
});

describe("the secret operations", () => {
  it("stay user_direct: Lead is refused even in the user's own live turn, and the list says so", async () => {
    liveUserTurn("turn-user");
    const target = { type: "model_settings", id: "models" } as const;
    const saved: unknown[] = [];
    const services = {
      modelSettings: {
        summary: () => ({ brain: [], fast: [], maxBackups: 3 }),
        saveFastModel: async (request: unknown) => { saved.push(request); return { summary: "saved" }; },
      },
    } as unknown as UiActionServices;
    const listed = await listLeadUiActions(db, target, { turnId: "turn-user", services });
    for (const id of ["save_provider", "save_fast_model"]) {
      expect(listed.actions.find((action) => action.id === id), id).toMatchObject({ lead: "user_direct", leadReady: false });
    }
    await expect(runUiAction(db, {
      target, action: "save_fast_model",
      // 不带 key 也一样：这个操作带 key 字段，整个只有用户本人能做。
      input: { name: "快", baseUrl: "https://llm.example.com/v1", model: "m" },
      reason: "用户让我加一条直觉", caller: { kind: "lead", turnId: "turn-user" }, services,
    })).rejects.toMatchObject({ code: "user_direct" });
    expect(saved).toEqual([]);
  });
});

describe("allowing writes as the user", () => {
  function fakeConnections() {
    let state: ChannelConnectionState = {
      source: "slack", label: "Slack", mode: "session", modes: [{ mode: "session", needsSignIn: true, writesSwitch: true }],
      writes: false, writesBlocked: null, signIn: null,
    } as ChannelConnectionState;
    const service = {
      state: (source: string) => (source === "slack" ? state : null),
      setWrites: (_source: string, writes: boolean) => {
        state = { ...state, writes };
        return state;
      },
    } as unknown as ChannelConnectionService;
    return { services: { channelConnections: service } as UiActionServices, now: () => state };
  }

  it("lets Lead turn it on in the user's own live turn, tells the user in the Lead activity, and refuses other turns", async () => {
    const { services, now } = fakeConnections();
    const target = { type: "channel_connection", id: "slack" } as const;
    await expect(runUiAction(db, { target, action: "allow_writes", reason: "我想代他发", caller: { kind: "lead", turnId: null }, services }))
      .rejects.toMatchObject({ code: "needs_user_turn" });
    expect(now().writes).toBe(false);

    liveUserTurn("turn-user");
    const listed = await listLeadUiActions(db, target, { turnId: "turn-user", services });
    expect(listed.actions.find((action) => action.id === "allow_writes")).toMatchObject({ lead: "user_turn", leadReady: true });
    await runUiAction(db, { target, action: "allow_writes", reason: "用户说替他回同事", caller: { kind: "lead", turnId: "turn-user" }, services });
    expect(now().writes).toBe(true);
    expect(ledger().at(-1)).toMatchObject({
      action: "allow_writes", authority: "on_behalf", onBehalfOf: "user", level: "digest",
      summary: expect.stringContaining("stop writing as you"),
    });
  });
});
