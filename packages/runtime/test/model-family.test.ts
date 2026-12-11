// 停用的模型家族（工单 #647）。起因：用户停用了 Codex，也说过执行者和核查员都不用 GPT，
// 通道派的子 agent 照样跑在 pi 上、经代理用了 magpie/auto/gpt-*。停用执行器挡不住经别的 runtime 或代理的同一家。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import {
  disabledModelFamilies, isModelFamilyDisabled, modelFamilyOf, runModelFamilyBlock, runtimeBlockedByModelFamily,
} from "../src/model-family.js";
import { AgentTaskRuntimeUnavailableError, pickAgentTaskRuntime } from "../src/registry.js";

const noGpt = { PLC_DISABLED_MODEL_FAMILIES: "gpt" };

describe("which family a model belongs to", () => {
  it("reads every segment of a proxied spec, so a gateway route does not hide the family", () => {
    expect(modelFamilyOf("magpie/auto/gpt-6.1-terra")).toBe("gpt");
    expect(modelFamilyOf("magpie/codex/gpt-6.2-sol")).toBe("gpt");
    expect(modelFamilyOf("openai/o3-mini")).toBe("gpt");
    expect(modelFamilyOf("o3")).toBe("gpt");
    expect(modelFamilyOf("vibeproxy/claude-sonnet-5-5-high")).toBe("claude");
    expect(modelFamilyOf("sonnet")).toBe("claude");
    expect(modelFamilyOf("opus")).toBe("claude");
    expect(modelFamilyOf("vibeproxy/gemini-3.8-flash-high")).toBe("gemini");
    expect(modelFamilyOf("acme/deepseek-v4.1-flash")).toBe("deepseek");
  });

  it("does not guess: an unknown model has no family", () => {
    expect(modelFamilyOf("acme/house-model-7")).toBeNull();
    expect(modelFamilyOf("")).toBeNull();
    expect(modelFamilyOf(null)).toBeNull();
  });

  it("keeps only known families from the environment", () => {
    expect(disabledModelFamilies({ PLC_DISABLED_MODEL_FAMILIES: " GPT , nope,gpt,claude" })).toEqual(["gpt", "claude"]);
    expect(isModelFamilyDisabled("magpie/auto/gpt-6.1-terra", noGpt)).toBe(true);
    expect(isModelFamilyDisabled("vibeproxy/claude-haiku-5-5", noGpt)).toBe(false);
    expect(isModelFamilyDisabled("magpie/auto/gpt-6.1-terra", {})).toBe(false);
  });
});

describe("blocking a runtime and model", () => {
  it("blocks the runtime that only runs the disabled family, whatever the model", () => {
    expect(runtimeBlockedByModelFamily("codex", noGpt)).toMatch(/GPT/);
    expect(runModelFamilyBlock("codex", null, noGpt)).toMatch(/GPT/);
    expect(runtimeBlockedByModelFamily("claude", noGpt)).toBeNull();
    expect(runtimeBlockedByModelFamily("pi", noGpt)).toBeNull();
  });

  it("blocks pi only when this run's model is of the disabled family", () => {
    expect(runModelFamilyBlock("pi", "magpie/auto/gpt-6.1-terra", noGpt)).toMatch(/GPT/);
    expect(runModelFamilyBlock("pi", "vibeproxy/claude-sonnet-5-5", noGpt)).toBeNull();
  });

  it("looks at pi's own default model when the run names none", () => {
    const dir = tempDir("plc-model-family-pi-");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProvider: "magpie", defaultModel: "auto/gpt-6.1-terra" }));
    expect(runModelFamilyBlock("pi", null, { ...noGpt, PI_CODING_AGENT_DIR: dir })).toMatch(/GPT/);
    expect(runModelFamilyBlock("pi", null, { ...noGpt, PLC_PI_MODEL: "vibeproxy/claude-haiku-5-5", PI_CODING_AGENT_DIR: dir })).toBeNull();
  });

  it("changes nothing while no family is disabled", () => {
    expect(runModelFamilyBlock("codex", null, {})).toBeNull();
    expect(runModelFamilyBlock("pi", "magpie/auto/gpt-6.1-terra", {})).toBeNull();
  });
});

describe("picking the runtime of an agent task with a disabled family", () => {
  it("skips Claude Code when Claude is disabled, and says why when nothing is left", () => {
    const env = { PLC_DISABLED_RUNTIMES: "pi", PLC_DISABLED_MODEL_FAMILIES: "claude" };
    expect(() => pickAgentTaskRuntime({}, env)).toThrow(AgentTaskRuntimeUnavailableError);
    expect(() => pickAgentTaskRuntime({}, env)).toThrow(/Claude（Anthropic）/);
  });

  it("keeps pi when GPT is disabled: the in-process session picks a model of another family", () => {
    expect(pickAgentTaskRuntime({}, { PLC_DISABLED_RUNTIMES: "codex", ...noGpt })).toEqual({ runtime: "pi", model: null, effort: null });
  });
});
