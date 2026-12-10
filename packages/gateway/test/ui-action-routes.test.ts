// 网关的操作层入口（performUserUiAction）核对调用方凭证的 scope：要有操作定义里写的那一个（审查 2026-10-22 的建议）。
import { beforeEach, describe, expect, it } from "vitest";
import { join } from "node:path";
import { tempDir } from "@pi-lead-child/core/testing";
import { UiActionError } from "@pi-lead-child/engine";
import { createLoopbackBinding, getBinding, openDb, type Db } from "@pi-lead-child/store";
import { performUserUiAction } from "../src/ui-action-routes.js";

let db: Db;

beforeEach(() => {
  db = openDb(join(tempDir("plc-ui-action-routes-"), "plc.db"));
});

const source = { client: "web" as const, deviceName: "Mac 网页", loopback: true, fromThisMachine: true };

describe("performUserUiAction", () => {
  it("refuses a credential without the scope the definition asks for, and does nothing", async () => {
    const { binding: phone } = createLoopbackBinding(db, { name: "iPhone" });
    const { binding: caller } = createLoopbackBinding(db, { name: "Mac 网页" });
    const ctx = { db, services: {}, log: () => {} };
    const refused = await performUserUiAction(ctx, {
      target: { type: "device", id: phone.id }, action: "revoke", binding: caller, scopes: ["tickets:view", "tickets:create"], source,
    }).then(() => null, (caught: unknown) => caught);
    expect(refused).toBeInstanceOf(UiActionError);
    expect((refused as UiActionError).code).toBe("forbidden");
    expect(getBinding(db, phone.id)?.status).toBe("active");

    const done = await performUserUiAction(ctx, {
      target: { type: "device", id: phone.id }, action: "revoke", binding: caller, scopes: ["admin"], source,
    });
    expect(done.authority).toBe("user");
    expect(getBinding(db, phone.id)?.status).toBe("revoked");
  });
});

// 常设规则（工单 #634）：页面的「以后同类都允许」和 Fairy 的 perform_action 调同一个操作定义。页面入口按卡上存下的操作建规则。
describe("performUserUiAction for standing approvals", () => {
  it("creates a rule from a write confirmation, and the rule shows up as active", async () => {
    const { binding } = createLoopbackBinding(db, { name: "Mac 网页" });
    const services = {
      standingApprovals: {
        screenHostCommand: () => ({ hits: [], logged: [] }),
        connectionConfirmation: (id: string) => (id === "cfm_abcdefghijkl" ? { key: "notion", label: "Notion", tool: "update_page", state: "pending" } : null),
        isDestructiveTool: () => false,
      },
    };
    const done = await performUserUiAction({ db, services, log: () => {} }, {
      target: { type: "standing_approvals", id: "lead" }, action: "create", input: { card: "cfm_abcdefghijkl" },
      binding, scopes: ["approvals:respond"], source,
    });
    expect(done.authority).toBe("user");
    expect(db.prepare("SELECT kind, summary, binding_id, revoked_at, paused_at FROM standing_approvals").all()).toEqual([
      { kind: "connection_write", summary: "Notion 的 update_page 写入", binding_id: binding.id, revoked_at: null, paused_at: null },
    ]);
  });
});
