// 用户停用一家模型（工单 #647）。起因：用户停用了 Codex、也说过执行者和核查员都不用 GPT，
// 通道派的子 agent 照样跑在 pi 上、经代理用了 magpie/auto/gpt-*。停用一家以后：
//   - 只能跑这一家的 runtime（GPT 对 Codex）在自动选择、选核查员、选型建议里都跳过；
//   - pi 照样能用，但这一家的模型不进选型建议；
//   - 点名这一家模型的执行请求不派发，挂起并叫醒 Lead 改派（和停用执行器一样）。
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import type { RuntimeId } from "@pi-lead-child/core";
import type { RuntimeCapabilities } from "@pi-lead-child/runtime";
import { createItem, listInbox, openDb } from "@pi-lead-child/store";
import { createDispatcher } from "../src/coordinator/dispatch.js";
import { pickReviewRuntime, reviewerUnavailableReason } from "../src/coordinator/reviewer-choice.js";
import { routeCandidates, type ModelCatalog } from "../src/index.js";
import { formatRuntimeCatalogForLead, selectChildRuntime, type RuntimeCatalog } from "../src/runtime-catalog.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

const caps = (review: boolean): RuntimeCapabilities => ({
  streaming: true, steering: false, resume: true, interrupt: true, approvals: false, mcp: true, executableReadOnlyReview: review,
});

function catalog(): RuntimeCatalog {
  const entry = (id: RuntimeId, review: boolean, models: string[]) => ({
    id, available: true, executable: `/bin/${id}`, defaultModel: models[0] ?? null, models,
    capabilities: caps(review), reason: null,
  });
  return {
    entries: [
      entry("codex", true, ["gpt-5.5"]), entry("claude", false, []),
      entry("pi", false, ["magpie/auto/gpt-6.1-terra", "vibeproxy/claude-sonnet-5-5"]),
    ],
  };
}

const NO_MODELS: ModelCatalog = { refreshedAt: "2026-12-11T00:00:00.000Z", runtimes: [] };
const noGpt = { PLC_DISABLED_MODEL_FAMILIES: "gpt", PLC_PI_MODEL: "vibeproxy/claude-sonnet-5-5" };

describe("choosing a runtime while a model family is disabled", () => {
  it("skips the runtime that only runs that family when nothing is named", () => {
    expect(selectChildRuntime({ env: {}, catalog: catalog() }).runtime).toBe("codex");
    expect(selectChildRuntime({ env: noGpt, catalog: catalog() }).runtime).toBe("claude");
  });

  it("refuses Codex by name with the family as the reason", () => {
    expect(() => selectChildRuntime({ env: noGpt, catalog: catalog(), requested: "codex" })).toThrow(/GPT/);
  });

  it("skips pi when its own default model is of that family", () => {
    const env = { PLC_DISABLED_MODEL_FAMILIES: "gpt", PLC_PI_MODEL: "magpie/auto/gpt-6.1-terra", PLC_DISABLED_RUNTIMES: "claude" };
    expect(() => selectChildRuntime({ env, catalog: catalog() })).toThrow();
    expect(selectChildRuntime({ env: { ...env, PLC_PI_MODEL: "vibeproxy/claude-sonnet-5-5" }, catalog: catalog() }).runtime).toBe("pi");
  });

  it("moves the reviewer past Codex, and past a GPT model on pi", () => {
    vi.stubEnv("PLC_DISABLED_MODEL_FAMILIES", "gpt");
    vi.stubEnv("PLC_PI_MODEL", "vibeproxy/claude-sonnet-5-5");
    expect(pickReviewRuntime(null)).toBe("claude");
    expect(reviewerUnavailableReason(null, "codex")).toMatch(/GPT/);
    expect(reviewerUnavailableReason(null, "pi", { model: "magpie/auto/gpt-6.1-terra" })).toMatch(/GPT/);
    expect(reviewerUnavailableReason(null, "pi", { model: "vibeproxy/claude-sonnet-5-5" })).toBeNull();
  });

  it("leaves that family out of the route suggestion, each with its reason, and keeps pi's other models", () => {
    vi.stubEnv("PLC_DISABLED_MODEL_FAMILIES", "gpt");
    const { candidates, excluded } = routeCandidates({ role: "executor", catalog: catalog(), modelCatalog: NO_MODELS });
    expect(candidates).toEqual([{ runtime: "claude", models: [] }, { runtime: "pi", models: ["vibeproxy/claude-sonnet-5-5"] }]);
    expect(excluded).toEqual([
      { runtime: "codex", reason: expect.stringContaining("GPT") },
      { runtime: "pi", model: "magpie/auto/gpt-6.1-terra", reason: expect.stringContaining("GPT") },
    ]);
  });

  it("tells Lead which families are disabled in the runtime catalog text", () => {
    vi.stubEnv("PLC_DISABLED_MODEL_FAMILIES", "gpt");
    expect(formatRuntimeCatalogForLead(catalog())).toContain("用户停用的模型家族：GPT（OpenAI）");
  });
});

describe("dispatching while a model family is disabled", () => {
  it("holds an executor request for a GPT model on pi, wakes Lead once, and releases it when the family is enabled", () => {
    const db = openDb(join(tempDir("plc-family-hold-"), "plc.db"));
    const itemId = createItem(db, { title: "t", brief: "b", createdBy: "lead" });
    const dispatcher = createDispatcher(db);
    const requestId = dispatcher.request({
      itemId, role: "executor", purpose: "execution", runtime: "pi", model: "magpie/auto/gpt-6.1-terra",
      trigger: "user-retry", idempotencyKey: `r:${itemId}`,
    });

    vi.stubEnv("PLC_DISABLED_MODEL_FAMILIES", "gpt");
    expect(dispatcher.claimNext()).toBeNull();
    expect(dispatcher.claimNext()).toBeNull();
    const held = db.prepare("SELECT state, suspended_reason FROM dispatch_requests WHERE id=?").get(requestId) as {
      state: string; suspended_reason: string;
    };
    expect(held.state).toBe("pending");
    expect(held.suspended_reason).toContain("GPT");
    const notes = listInbox(db).filter((row) => row.summary.includes(`#${requestId}`));
    expect(notes).toHaveLength(1);
    expect(JSON.parse(notes[0]!.payload ?? "{}")).toMatchObject({ wakeLead: true, modelFamilyBlocked: true });

    vi.stubEnv("PLC_DISABLED_MODEL_FAMILIES", "");
    expect(dispatcher.claimNext()).toMatchObject({ requestId, runtime: "pi" });
  });
});
