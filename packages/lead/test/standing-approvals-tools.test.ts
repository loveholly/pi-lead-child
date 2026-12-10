// 常设规则接到 Fairy 的两个发卡点（工单 #634）：run_on_host 和连接写入。核对：
//   - 有规则时不发卡，按「用户点了确认」的路径直接执行；host_command.started 记 turnOrigin standing_approval、
//     authority standing 和规则编号；写一条 standing_approval.used；
//   - 没有规则、规则暂停了、或者碰到底线时照旧发卡，什么都不执行。
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { ConnectionHub, Vault } from "@pi-lead-child/connections";
import { FakeVendor } from "@pi-lead-child/connections/testing";
import { hostCommandMatches } from "@pi-lead-child/engine";
import { HOST_COMMAND_STARTED_KIND, STANDING_APPROVAL_USED_KIND } from "@pi-lead-child/protocol";
import { getStandingApproval, insertStandingApproval, listEvents, openDb, type Db } from "@pi-lead-child/store";
import { createConnectionTools } from "../src/connection-tools.js";
import { standingConnectionWrite } from "../src/standing-approvals.js";
import { createLeadTools, type LeadDeps } from "../src/tools.js";
import type { LeadTurnOrigin } from "../src/turn-origin.js";

const NOW = new Date("2026-12-09T10:00:00.000Z");
// Slack 消息叫醒的一轮：免沙箱关着，run_on_host 本来都发卡。规则在外部的一轮里照样能用（方案 3.9 节）。
const slackTurn: LeadTurnOrigin = { external: true, timer: null, externalBy: [{ via: "message", source: "slack" }], externalEvents: [3] };

function rule(db: Db, kind: "host_command" | "connection_write", match: Record<string, unknown>) {
  return insertStandingApproval(db, {
    kind, match, summary: "测试规则", sourceCard: "rcc_testtesttest", bindingId: null, createdBy: "user via test", now: NOW,
  }).row;
}

describe("run_on_host with a standing rule", () => {
  let db: Db;
  let dir: string;
  let deps: LeadDeps;
  const runOnHost = () => createLeadTools(deps).find((tool: any) => tool.name === "run_on_host") as any;

  beforeEach(() => {
    dir = tempDir("plc-standing-host-");
    db = openDb(join(dir, "plc.db"));
    deps = { db, dbPath: join(dir, "plc.db"), dataDir: dir, currentTurnId: () => null, turnOrigin: () => slackTurn };
  });

  it("runs the command without a card and records the rule in the ledger", async () => {
    const marker = join(dir, "ran.txt");
    const command = `touch ${marker}`;
    const ruleRow = rule(db, "host_command", hostCommandMatches(command, dir, dir)[0]!);
    const result = await runOnHost().execute("t", { command, cwd: dir, reason: "用户以前定过规则" });
    expect(result.isError).not.toBe(true);
    expect(result.content[0].text).toContain(`第 ${ruleRow.id} 条`);
    expect(result.details).toMatchObject({ exitCode: 0, standingApprovalId: ruleRow.id });
    expect(existsSync(marker)).toBe(true);
    expect(listEvents(db, { kind: HOST_COMMAND_STARTED_KIND }).map((event) => event.payload)).toEqual([expect.objectContaining({
      turnOrigin: "standing_approval", via: "run_on_host", authority: "standing", standingApprovalId: ruleRow.id, confirmationId: null,
    })]);
    expect(listEvents(db, { kind: STANDING_APPROVAL_USED_KIND }).map((event) => event.payload)).toEqual([expect.objectContaining({
      id: ruleRow.id, authority: "standing", operation: { command, cwd: dir }, useCount: 1,
    })]);
    expect(getStandingApproval(db, ruleRow.id)!.use_count).toBe(1);
  });

  it("sends the card as before when the rule is paused, or when the command touches a floor", async () => {
    const marker = join(dir, "ran.txt");
    const command = `touch ${marker}`;
    const ruleRow = rule(db, "host_command", hostCommandMatches(command, dir, dir)[0]!);
    db.prepare("UPDATE standing_approvals SET paused_at = ? WHERE id = ?").run(NOW.toISOString(), ruleRow.id);
    const paused = await runOnHost().execute("t", { command, cwd: dir, reason: "r" });
    expect(JSON.parse(paused.content[0].text)).toMatchObject({ refused: true, kind: "needs_authorization" });

    // Fairy 自报会花钱：底线 F1，规则覆盖它也照样发卡。
    db.prepare("UPDATE standing_approvals SET paused_at = NULL WHERE id = ?").run(ruleRow.id);
    const spends = await runOnHost().execute("t", { command, cwd: dir, reason: "r", spends_money: true });
    expect(JSON.parse(spends.content[0].text)).toMatchObject({ refused: true, kind: "needs_authorization" });
    expect(existsSync(marker)).toBe(false);
    expect(listEvents(db, { kind: STANDING_APPROVAL_USED_KIND })).toEqual([]);
  });
});

describe("a connection write with a standing rule", () => {
  async function setup() {
    const db = openDb(join(tempDir("plc-standing-conn-"), "plc.db"));
    const vendor = new FakeVendor(() => Date.now(), {
      tools: [
        { name: "update_page", description: "Update a page", inputSchema: { type: "object", properties: { id: { type: "string" } } } },
        { name: "delete_page", description: "Delete a page", inputSchema: { type: "object" }, annotations: { destructiveHint: true } },
        { name: "get_self", description: "Who am I", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
      ],
    });
    const hub = new ConnectionHub({
      db, vault: new Vault(randomBytes(32)), config: { clients: {} }, redirectUri: () => "http://127.0.0.1:47130/oauth/callback",
      fetch: vendor.fetch, gh: { token: async () => null }, ghInstalled: () => false,
    });
    const started = await hub.addCustom(vendor.mcpUrl);
    if (started.flow !== "browser") throw new Error("expected a browser flow");
    await hub.completeCallback({ ...vendor.approve(started.authorizeUrl), error: null, errorDescription: null });
    const key = hub.list().find((item) => item.provider === "custom")!.key;
    const turn = { currentTurnId: () => null, turnOrigin: () => slackTurn };
    const [, , callTool] = createConnectionTools(hub, { standing: (connection, tool) => standingConnectionWrite(db, turn, hub, connection, tool) });
    const call = async (params: Record<string, unknown>) => (callTool as any).execute("call-1", params, undefined, undefined, {});
    return { db, vendor, key, call };
  }

  it("writes without a confirmation and records the rule; a destructive tool still asks", async () => {
    const { db, vendor, key, call } = await setup();
    const ruleRow = rule(db, "connection_write", { connection: key, tool: "update_page" });
    const written = await call({ connection: key, tool: "update_page", arguments: { id: "7" }, summary: "改标题" });
    expect(written.details).toMatchObject({ tool: "update_page", standingApprovalId: ruleRow.id });
    expect(written.content[0].text).toContain(`第 ${ruleRow.id} 条`);
    expect(vendor.calls.some((entry) => entry.tool === "update_page")).toBe(true);
    expect(listEvents(db, { kind: STANDING_APPROVAL_USED_KIND }).map((event) => event.payload)).toEqual([expect.objectContaining({
      id: ruleRow.id, authority: "standing", operation: { connection: key, tool: "update_page" },
    })]);

    // 底线 F10：声明会删除的工具，库里有覆盖它的规则也照样要确认。
    rule(db, "connection_write", { connection: key, tool: "delete_page" });
    const deleted = JSON.parse((await call({ connection: key, tool: "delete_page", arguments: {}, summary: "删页" })).content[0].text);
    expect(deleted).toMatchObject({ ok: false, status: "confirmation_required" });
    expect(vendor.calls.some((entry) => entry.tool === "delete_page")).toBe(false);
  });

  it("asks as before when there is no rule", async () => {
    const { vendor, key, call } = await setup();
    const result = JSON.parse((await call({ connection: key, tool: "update_page", arguments: { id: "7" }, summary: "改标题" })).content[0].text);
    expect(result).toMatchObject({ ok: false, status: "confirmation_required" });
    expect(vendor.calls.some((entry) => entry.tool === "update_page")).toBe(false);
  });
});
