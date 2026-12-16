// 用户定的缺省模型之后被停用（工单 #741）。#735 加了缺省执行者和核查员；用户后来停用了缺省模型所在的家族，工单又点名同一个
// 执行器时，runModelFor 还是拿缺省模型，派发请求就一直挂在停用的家族上，不改用这个执行器上下一个允许的模型。
// 现在：改用下一个允许的模型（这个执行器自己的缺省），在工单上写明；一个允许的都没有时报一条要用户处理的故障。
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { formatAgentDefault } from "@pi-lead-child/runtime";
import { createItem, createRun, listInbox, openDb, transition, updateRun, type Db } from "@pi-lead-child/store";
import { createDispatcher } from "../src/coordinator/dispatch.js";
import { itemReviewer } from "../src/coordinator/reviewer-choice.js";
import { runModelChoice, runModelFor } from "../src/coordinator/run-choice.js";
import { automaticReviewRequest, automaticReviewRuntime } from "../src/pipeline/automatic-review.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

const GEMINI_FLASH = "vibeproxy/gemini-3.8-flash";
const SONNET = "vibeproxy/claude-sonnet-5-5";
const geminiOnPi = formatAgentDefault({ runtime: "pi", model: GEMINI_FLASH, effort: "high" });
const freshDb = (): Db => openDb(join(tempDir("plc-default-disabled-"), "plc.db"));

function skipNotes(db: Db, itemId: number): Array<{ role: string; model: string | null; message: string }> {
  return (db.prepare(
    "SELECT payload FROM activities WHERE item_id=? AND json_extract(payload, '$.decision')='agent_default_skipped' ORDER BY id",
  ).all(itemId) as Array<{ payload: string }>).map((row) => JSON.parse(row.payload));
}

// 交付过、等核查的工单。执行者在 Claude Code 上，所以系统选核查员时不会因为「避开执行者」跳过 pi。
function delivered(db: Db): number {
  const itemId = createItem(db, {
    title: "delivered", brief: "b", createdBy: "user", verificationPolicy: "independent_reviewer", runtime: "claude",
  });
  transition(db, { itemId, to: "active", actor: "system", reason: "test" });
  const runId = createRun(db, { itemId, role: "executor", purpose: "execution", runtime: "claude" });
  updateRun(db, runId, { state: "finished", endedAt: true, exitCode: 0 });
  transition(db, { itemId, to: "review", actor: "child", reason: "done", runId });
  return itemId;
}

describe("choosing the model when the default model's family is disabled", () => {
  const item = { requested_runtime: "pi" as const, requested_model: null };

  it("uses the default model while its family is allowed", () => {
    vi.stubEnv("PLC_DEFAULT_EXECUTOR", geminiOnPi);
    vi.stubEnv("PLC_PI_MODEL", SONNET);
    expect(runModelChoice({ role: "executor", runtime: "pi", item })).toEqual({ model: GEMINI_FLASH, skippedDefault: null, noAllowedModel: null });
  });

  it("moves to the runtime's own default model and says why, for the executor and the reviewer alike", () => {
    vi.stubEnv("PLC_DEFAULT_EXECUTOR", geminiOnPi);
    vi.stubEnv("PLC_DEFAULT_REVIEWER", geminiOnPi);
    vi.stubEnv("PLC_DISABLED_MODEL_FAMILIES", "gemini");
    vi.stubEnv("PLC_PI_MODEL", SONNET);
    for (const role of ["executor", "reviewer"] as const) {
      const choice = runModelChoice({ role, runtime: "pi", item });
      expect(choice.model).toBe(SONNET);
      expect(choice.noAllowedModel).toBeNull();
      expect(choice.skippedDefault).toContain(role === "executor" ? "缺省执行者" : "缺省核查员");
      expect(choice.skippedDefault).toMatch(/gemini-3\.8-flash.*现在不能用.*Gemini.*改用 Pi agent 的vibeproxy\/claude-sonnet-5-5。$/);
      expect(runModelFor({ role, runtime: "pi", item })).toBe(SONNET);
    }
  });

  it("keeps a model someone chose for this run, even when its family is disabled", () => {
    vi.stubEnv("PLC_DEFAULT_EXECUTOR", geminiOnPi);
    vi.stubEnv("PLC_DISABLED_MODEL_FAMILIES", "gemini");
    vi.stubEnv("PLC_PI_MODEL", SONNET);
    expect(runModelChoice({ role: "executor", runtime: "pi", item, explicit: "vibeproxy/gemini-2.5-pro" }))
      .toEqual({ model: "vibeproxy/gemini-2.5-pro", skippedDefault: null, noAllowedModel: null });
  });

  it("reports no allowed model when the runtime's own default is of the disabled family too", () => {
    vi.stubEnv("PLC_DEFAULT_EXECUTOR", geminiOnPi);
    vi.stubEnv("PLC_DEFAULT_REVIEWER", geminiOnPi);
    vi.stubEnv("PLC_DISABLED_MODEL_FAMILIES", "gemini");
    vi.stubEnv("PLC_PI_MODEL", "vibeproxy/gemini-2.5-pro");
    for (const role of ["executor", "reviewer"] as const) {
      const choice = runModelChoice({ role, runtime: "pi", item });
      expect(choice.model).toBe(GEMINI_FLASH);
      expect(choice.skippedDefault).toBeNull();
      expect(choice.noAllowedModel).toMatch(/现在不能用.*Pi agent 上也没有别的允许的模型，它自己的缺省模型 vibeproxy\/gemini-2\.5-pro 也不能用：用户停用了 Gemini/);
    }
  });
});

describe("dispatching to the runtime of a disabled default model", () => {
  it("runs the executor on the next allowed model of the named runtime and notes it on the ticket", () => {
    vi.stubEnv("PLC_DEFAULT_EXECUTOR", geminiOnPi);
    vi.stubEnv("PLC_DISABLED_MODEL_FAMILIES", "gemini");
    vi.stubEnv("PLC_PI_MODEL", SONNET);
    const db = freshDb();
    const itemId = createItem(db, { title: "t", brief: "b", createdBy: "lead", runtime: "pi" });
    const dispatcher = createDispatcher(db);
    const requestId = dispatcher.request({
      itemId, role: "executor", purpose: "execution", trigger: "user-retry", idempotencyKey: `r:${itemId}`,
    });
    // 缺省的推理强度是给缺省模型选的，换了模型就不带。
    expect(db.prepare("SELECT runtime, model, effort FROM dispatch_requests WHERE id=?").get(requestId))
      .toEqual({ runtime: "pi", model: SONNET, effort: null });
    expect(skipNotes(db, itemId)).toEqual([expect.objectContaining({ role: "executor", model: SONNET })]);
    expect(skipNotes(db, itemId)[0]!.message).toMatch(/缺省执行者.*现在不能用.*Gemini.*改用/);

    expect(dispatcher.claimNext()).toMatchObject({ requestId, runtime: "pi", model: SONNET });
    expect(db.prepare("SELECT suspended_reason FROM dispatch_requests WHERE id=?").get(requestId)).toEqual({ suspended_reason: null });
    expect(skipNotes(db, itemId)).toHaveLength(1);
  });

  it("holds the executor and raises one blocker for the user when no model of that runtime is allowed", () => {
    vi.stubEnv("PLC_DEFAULT_EXECUTOR", geminiOnPi);
    vi.stubEnv("PLC_DISABLED_MODEL_FAMILIES", "gemini");
    vi.stubEnv("PLC_PI_MODEL", "vibeproxy/gemini-2.5-pro");
    const db = freshDb();
    const itemId = createItem(db, { title: "t", brief: "b", createdBy: "lead", runtime: "pi" });
    const dispatcher = createDispatcher(db);
    const requestId = dispatcher.request({
      itemId, role: "executor", purpose: "execution", trigger: "user-retry", idempotencyKey: `r:${itemId}`,
    });
    // 不落到别的停用的模型：请求还是用户定的那个，由 gate 挂起。
    expect(db.prepare("SELECT model FROM dispatch_requests WHERE id=?").get(requestId)).toEqual({ model: GEMINI_FLASH });

    expect(dispatcher.claimNext()).toBeNull();
    expect(dispatcher.claimNext()).toBeNull();
    const held = db.prepare("SELECT state, suspended_reason FROM dispatch_requests WHERE id=?").get(requestId) as {
      state: string; suspended_reason: string;
    };
    expect(held.state).toBe("pending");
    expect(held.suspended_reason).toMatch(/缺省执行者.*也没有别的允许的模型/);
    const rows = listInbox(db).filter((row) => row.item_id === itemId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ severity: "blocker" });
    expect(rows[0]!.summary).toMatch(new RegExp(`工单 #${itemId} 的执行没有派出去：没有允许的执行者和模型`));
    expect(JSON.parse(rows[0]!.payload ?? "{}")).toMatchObject({
      kind: "no_allowed_agent", entry: "executor_dispatch", needsUser: true, wakeLead: true, dispatchRequestId: requestId,
    });

    vi.stubEnv("PLC_DISABLED_MODEL_FAMILIES", "");
    expect(dispatcher.claimNext()).toMatchObject({ requestId, runtime: "pi", model: GEMINI_FLASH });
  });

  it("keeps the reviewer on the default reviewer's runtime with its next allowed model, and notes it", () => {
    vi.stubEnv("PLC_DEFAULT_REVIEWER", geminiOnPi);
    vi.stubEnv("PLC_DISABLED_MODEL_FAMILIES", "gemini");
    vi.stubEnv("PLC_PI_MODEL", SONNET);
    const db = freshDb();
    const itemId = delivered(db);
    expect(itemReviewer(db, itemId)).toMatchObject({ runtime: "pi", model: null, effort: null });
    const dispatcher = createDispatcher(db);
    const requestId = dispatcher.request(automaticReviewRequest(itemId, 1, automaticReviewRuntime(db, itemId)));
    expect(db.prepare("SELECT runtime, model, effort FROM dispatch_requests WHERE id=?").get(requestId))
      .toEqual({ runtime: "pi", model: SONNET, effort: null });
    expect(skipNotes(db, itemId)).toEqual([expect.objectContaining({ role: "reviewer", model: SONNET })]);
    expect(skipNotes(db, itemId)[0]!.message).toMatch(/缺省核查员.*现在不能用.*Gemini.*改用/);

    expect(dispatcher.claimNext()).toMatchObject({ requestId, role: "reviewer", runtime: "pi", model: SONNET });
  });

  it("holds the review and raises one blocker for the user when no reviewer is allowed", () => {
    vi.stubEnv("PLC_DEFAULT_REVIEWER", geminiOnPi);
    vi.stubEnv("PLC_DISABLED_MODEL_FAMILIES", "gemini");
    vi.stubEnv("PLC_PI_MODEL", "vibeproxy/gemini-2.5-pro");
    vi.stubEnv("PLC_DISABLED_RUNTIMES", "codex,claude");
    const db = freshDb();
    const itemId = delivered(db);
    const dispatcher = createDispatcher(db);
    const requestId = dispatcher.request(automaticReviewRequest(itemId, 1, automaticReviewRuntime(db, itemId)));
    expect(db.prepare("SELECT runtime, model FROM dispatch_requests WHERE id=?").get(requestId)).toEqual({ runtime: "pi", model: GEMINI_FLASH });

    expect(dispatcher.claimNext()).toBeNull();
    expect(dispatcher.claimNext()).toBeNull();
    const held = db.prepare("SELECT state, suspended_reason FROM dispatch_requests WHERE id=?").get(requestId) as {
      state: string; suspended_reason: string;
    };
    expect(held.state).toBe("pending");
    expect(held.suspended_reason).toMatch(/缺省核查员.*也没有别的允许的模型/);
    const blockers = listInbox(db).filter((row) => row.item_id === itemId && row.severity === "blocker");
    expect(blockers).toHaveLength(1);
    expect(JSON.parse(blockers[0]!.payload ?? "{}")).toMatchObject({ kind: "no_allowed_agent", entry: "reviewer_dispatch", needsUser: true });
  });
});
