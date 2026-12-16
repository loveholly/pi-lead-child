// 用户定的缺省执行者和核查员（工单 #735）：建单、派发、后台检查开的子 agent（和建单同一条路：selectChildRuntime、runModelFor、
// runEffortFor）、自动核查（reviewer-choice.ts）都先用它；被停用的执行器或模型家族挡住时按规则挑下一个允许的，并写明原因。
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import type { RuntimeId } from "@pi-lead-child/core";
import { formatAgentDefault, type RuntimeCapabilities } from "@pi-lead-child/runtime";
import { createItem, getItem, openDb, type Db } from "@pi-lead-child/store";
import { createDispatcher } from "../src/coordinator/dispatch.js";
import { itemReviewer, pickReviewRuntime } from "../src/coordinator/reviewer-choice.js";
import { runEffortFor, runModelFor } from "../src/coordinator/run-choice.js";
import { automaticReviewRequest, automaticReviewRuntime } from "../src/pipeline/automatic-review.js";
import { formatRuntimeCatalogForLead, persistSelectedRuntime, selectChildRuntime, type RuntimeCatalog } from "../src/runtime-catalog.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

const caps = (review: boolean): RuntimeCapabilities => ({
  streaming: true, steering: false, resume: true, interrupt: true, approvals: false, mcp: true, executableReadOnlyReview: review,
});

function catalog(): RuntimeCatalog {
  const entry = (id: RuntimeId, review: boolean) => ({
    id, available: true, executable: `/bin/${id}`, defaultModel: null, models: [], capabilities: caps(review), reason: null,
  });
  return { entries: [entry("codex", true), entry("claude", true), entry("pi", false)] };
}

const opus = (effort: string) => formatAgentDefault({ runtime: "claude", model: "opus", effort });
const freshDb = (): Db => openDb(join(tempDir("plc-agent-defaults-"), "plc.db"));

describe("creating and dispatching work without a named runtime", () => {
  it("picks the default executor before the catalog order", () => {
    expect(selectChildRuntime({ env: {}, catalog: catalog() }).runtime).toBe("codex");
    const picked = selectChildRuntime({ env: { PLC_DEFAULT_EXECUTOR: opus("medium") }, catalog: catalog() });
    expect(picked).toMatchObject({ runtime: "claude", source: "default" });
    expect(picked.skippedDefault).toBeUndefined();
  });

  it("does not let a named runtime be overridden by the default", () => {
    expect(selectChildRuntime({ env: { PLC_DEFAULT_EXECUTOR: opus("medium") }, catalog: catalog(), requested: "pi" }).runtime).toBe("pi");
  });

  it("skips a default the user disabled, picks the next allowed one and records why on the ticket", () => {
    const env = { PLC_DEFAULT_EXECUTOR: opus("medium"), PLC_DISABLED_MODEL_FAMILIES: "claude" };
    const picked = selectChildRuntime({ env, catalog: catalog() });
    expect(picked.runtime).toBe("codex");
    expect(picked.skippedDefault).toMatch(/缺省执行者是 Claude Code 的opus.*现在不能用.*Claude/);
    const db = freshDb();
    const itemId = createItem(db, { title: "t", brief: "b", createdBy: "lead" });
    persistSelectedRuntime(db, itemId, picked);
    const activity = db.prepare("SELECT payload FROM activities WHERE item_id=? AND json_extract(payload, '$.decision')='runtime_selected'")
      .get(itemId) as { payload: string };
    expect(JSON.parse(activity.payload).skippedDefault).toMatch(/现在不能用/);
  });

  it("fails instead of falling to a disabled runtime when no allowed candidate is left", () => {
    const env = { PLC_DEFAULT_EXECUTOR: opus("medium"), PLC_DISABLED_RUNTIMES: "codex,claude,pi" };
    expect(() => selectChildRuntime({ env, catalog: catalog() })).toThrow(/no healthy child runtime.*缺省执行者/);
  });

  it("uses the default's model and effort on its runtime, and only there", () => {
    vi.stubEnv("PLC_DEFAULT_EXECUTOR", opus("high"));
    const item = { requested_runtime: null, requested_model: null };
    expect(runModelFor({ role: "executor", runtime: "claude", item })).toBe("opus");
    expect(runModelFor({ role: "executor", runtime: "codex", item })).not.toBe("opus");
    expect(runModelFor({ role: "executor", runtime: "claude", item, explicit: "sonnet" })).toBe("sonnet");
    const db = freshDb();
    const itemId = createItem(db, { title: "t", brief: "b", createdBy: "lead" });
    const base = { itemId, role: "executor" as const, purpose: "execution", runtime: "claude" as RuntimeId };
    expect(runEffortFor(db, { ...base, model: "opus" })).toBe("high");
    expect(runEffortFor(db, { ...base, model: "sonnet" })).toBeUndefined();
  });

  it("queues an executor request on the default executor with its model and effort", () => {
    vi.stubEnv("PLC_DEFAULT_EXECUTOR", formatAgentDefault({ runtime: "pi", model: "vibeproxy/claude-opus-5-5", effort: "high" }));
    const db = freshDb();
    const itemId = createItem(db, { title: "t", brief: "b", createdBy: "lead" });
    const requestId = createDispatcher(db).request({
      itemId, role: "executor", purpose: "execution", trigger: "user-retry", idempotencyKey: `r:${itemId}`,
    });
    const row = db.prepare("SELECT runtime, model, effort FROM dispatch_requests WHERE id=?").get(requestId);
    expect(row).toEqual({ runtime: "pi", model: "vibeproxy/claude-opus-5-5", effort: "high" });
    expect(getItem(db, itemId)?.requested_runtime).toBe("pi");
  });

  it("tells Lead the defaults in the runtime catalog text", () => {
    vi.stubEnv("PLC_DEFAULT_EXECUTOR", opus("medium"));
    vi.stubEnv("PLC_DEFAULT_REVIEWER", opus("high"));
    const text = formatRuntimeCatalogForLead(catalog());
    expect(text).toContain("用户定的缺省执行者：Claude Code 的opus（推理强度 medium）");
    expect(text).toContain("用户定的缺省核查员：Claude Code 的opus（推理强度 high）");
  });
});

describe("the automatic review uses the default reviewer", () => {
  it("queues the review on the default reviewer with its model and effort, even when it is the executor's runtime", () => {
    vi.stubEnv("PLC_DEFAULT_REVIEWER", opus("high"));
    expect(pickReviewRuntime(null)).toBe("claude");
    const db = freshDb();
    const itemId = createItem(db, { title: "t", brief: "b", createdBy: "lead", runtime: "claude" });
    expect(itemReviewer(db, itemId)).toMatchObject({ runtime: "claude", model: "opus", effort: "high", chosenBy: "system" });
    const requestId = createDispatcher(db).request({ ...automaticReviewRequest(itemId, 1, automaticReviewRuntime(db, itemId)) });
    const row = db.prepare("SELECT runtime, model, effort FROM dispatch_requests WHERE id=?").get(requestId);
    expect(row).toEqual({ runtime: "claude", model: "opus", effort: "high" });
  });

  it("moves past a default reviewer the user disabled and drops its model", () => {
    vi.stubEnv("PLC_DEFAULT_REVIEWER", opus("high"));
    vi.stubEnv("PLC_DISABLED_MODEL_FAMILIES", "claude");
    vi.stubEnv("PLC_PI_MODEL", "acme/house-model-7");
    const db = freshDb();
    const itemId = createItem(db, { title: "t", brief: "b", createdBy: "lead" });
    const reviewer = itemReviewer(db, itemId);
    expect(reviewer.runtime).not.toBe("claude");
    expect(reviewer.model).toBeNull();
  });
});

// 工单 #735 返工：通道派的子 agent（purpose=lookup）只由派单器开。#716 以前的版本在 Fairy 停下代查以后往派发队列排了请求
// （12-16 #727 的 #557），挂在已取消的工单上一直 pending；工单被恢复时它会开一个带全部自带工具的普通执行。
describe("the dispatch queue and channel agent tasks", () => {
  it("refuses a new lookup request and points at the agent task dispatcher", () => {
    const db = freshDb();
    const itemId = createItem(db, { title: "t", brief: "b", createdBy: "system", purpose: "lookup" });
    expect(() => createDispatcher(db).request({
      itemId, role: "executor", purpose: "lookup", runtime: "claude", model: "opus", trigger: "runtime-recovery", idempotencyKey: `r:${itemId}`,
    })).toThrow(/never goes through the dispatch queue.*recover_ticket_run/);
    expect(db.prepare("SELECT COUNT(*) AS n FROM dispatch_requests").get()).toEqual({ n: 0 });
  });

  it("closes a lookup request an older version left pending, once, without touching the ticket's stage", () => {
    const db = freshDb();
    const itemId = createItem(db, { title: "t", brief: "b", createdBy: "system", purpose: "lookup" });
    db.prepare("UPDATE items SET stage='cancelled' WHERE id=?").run(itemId);
    const requestId = Number(db.prepare(
      `INSERT INTO dispatch_requests (item_id, role, purpose, runtime, model, trigger, idempotency_key)
       VALUES (?, 'executor', 'lookup', 'claude', 'opus', 'runtime-recovery', 'legacy-557')`,
    ).run(itemId).lastInsertRowid);
    const dispatcher = createDispatcher(db);
    expect(dispatcher.claimNext()).toBeNull();
    expect(dispatcher.claimNext()).toBeNull();
    expect(db.prepare("SELECT state FROM dispatch_requests WHERE id=?").get(requestId)).toEqual({ state: "cancelled" });
    const notes = db.prepare(
      "SELECT payload FROM activities WHERE item_id=? AND json_extract(payload, '$.decision')='lookup_request_cancelled'",
    ).all(itemId);
    expect(notes).toHaveLength(1);
    expect(getItem(db, itemId)?.stage).toBe("cancelled");
  });
});
