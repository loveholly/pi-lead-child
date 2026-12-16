// 用户定的缺省执行者和核查员（工单 #735）。起因：12-16 通道派的 4 张代查（Slack 上同事请用户评审 PR）跑在 pi 上，
// 模型按便宜的后台模型选，落到了 magpie/gemini/gemini-3.8-flash 和 magpie/auto/gpt-6.1-terra。用户要的是执行者 Claude Opus、
// 核查员 Claude Opus high：以前这只记在 Lead 的笔记里，通道派活读不到。
import { describe, expect, it } from "vitest";
import {
  agentDefault, agentDefaultBlock, formatAgentDefault, parseAgentDefault,
} from "../src/agent-defaults.js";
import {
  AgentTaskRuntimeUnavailableError, agentTaskRuntimeChoice, configuredReviewRuntime, pickAgentTaskRuntime, reviewRuntimeOrder,
} from "../src/registry.js";

const opusExecutor = { PLC_DEFAULT_EXECUTOR: formatAgentDefault({ runtime: "claude", model: "opus", effort: "high" }) };

describe("the user's default executor and reviewer", () => {
  it("parses only a registered runtime and one-line model and effort", () => {
    expect(parseAgentDefault('{"runtime":"claude","model":" opus ","effort":"high"}')).toEqual({ runtime: "claude", model: "opus", effort: "high" });
    expect(parseAgentDefault({ runtime: "pi" })).toEqual({ runtime: "pi", model: null, effort: null });
    expect(parseAgentDefault('{"runtime":"nope"}')).toBeNull();
    expect(parseAgentDefault("not json")).toBeNull();
    expect(parseAgentDefault({ runtime: "claude", model: "a\nb" })).toEqual({ runtime: "claude", model: null, effort: null });
    expect(agentDefault("executor", {})).toBeNull();
    expect(agentDefault("executor", opusExecutor)).toEqual({ runtime: "claude", model: "opus", effort: "high" });
  });

  it("says why a default cannot be used: a disabled runtime or a disabled family", () => {
    expect(agentDefaultBlock({ runtime: "claude", model: "opus", effort: null }, { PLC_DISABLED_RUNTIMES: "claude" })).toMatch(/停用了 Claude Code/);
    expect(agentDefaultBlock({ runtime: "pi", model: "magpie/auto/gpt-6.1-terra", effort: null }, { PLC_DISABLED_MODEL_FAMILIES: "gpt" }))
      .toMatch(/GPT/);
    expect(agentDefaultBlock({ runtime: "claude", model: "opus", effort: null }, {})).toBeNull();
  });
});

describe("channel tasks follow the user's default executor", () => {
  // 回归：没有缺省执行者这个设置时，代查一律先落到 pi（模型按便宜的后台模型选）。
  it("runs on the default executor with its model and effort, not on pi's cheap model", () => {
    expect(pickAgentTaskRuntime({}, opusExecutor)).toEqual({ runtime: "claude", model: "opus", effort: "high" });
  });

  it("hands a default pi model to the session factory", () => {
    const env = { PLC_DEFAULT_EXECUTOR: formatAgentDefault({ runtime: "pi", model: "vibeproxy/claude-opus-5-5", effort: null }) };
    expect(pickAgentTaskRuntime({}, env)).toEqual({ runtime: "pi", model: "vibeproxy/claude-opus-5-5", effort: null });
  });

  it("skips a default the user disabled and says so on the next allowed candidate", () => {
    const choice = pickAgentTaskRuntime({}, { ...opusExecutor, PLC_DISABLED_RUNTIMES: "claude" });
    expect(choice).toMatchObject({ runtime: "pi", model: null });
    expect(choice.skipped).toMatch(/缺省执行者是 Claude Code 的opus.*现在不能用.*停用了 Claude Code/);
  });

  it("never picks a model of a disabled family, also not through pi and a proxy", () => {
    const env = {
      PLC_DEFAULT_EXECUTOR: formatAgentDefault({ runtime: "pi", model: "magpie/auto/gpt-6.1-terra", effort: null }),
      PLC_DISABLED_MODEL_FAMILIES: "gpt",
    };
    const choice = pickAgentTaskRuntime({}, env);
    expect(choice.model ?? "").not.toMatch(/gpt/);
    expect(choice.skipped).toMatch(/GPT/);
  });

  it("skips a default executor that cannot run a channel task (Codex)", () => {
    const env = { PLC_DEFAULT_EXECUTOR: formatAgentDefault({ runtime: "codex", model: null, effort: null }) };
    const choice = pickAgentTaskRuntime({}, env);
    expect(choice.runtime).toBe("pi");
    expect(choice.skipped).toMatch(/跑不了通道派的子 agent/);
  });

  it("fails with every reason when no allowed candidate is left", () => {
    const env = { ...opusExecutor, PLC_DISABLED_RUNTIMES: "pi", PLC_DISABLED_MODEL_FAMILIES: "claude" };
    expect(() => pickAgentTaskRuntime({}, env)).toThrow(AgentTaskRuntimeUnavailableError);
    expect(() => pickAgentTaskRuntime({}, env)).toThrow(/缺省执行者.*Claude.*Pi agent/s);
  });

  it("reruns on the default executor's model when Lead names only the runtime", () => {
    expect(agentTaskRuntimeChoice("claude", {}, opusExecutor)).toEqual({ runtime: "claude", model: "opus", effort: "high" });
    expect(agentTaskRuntimeChoice("claude", { model: "sonnet" }, opusExecutor)).toEqual({ runtime: "claude", model: "sonnet", effort: "medium" });
  });
});

describe("the reviewer order starts with the user's default reviewer", () => {
  it("puts the default reviewer first, before PLC_REVIEW_RUNTIME", () => {
    const env = { PLC_DEFAULT_REVIEWER: formatAgentDefault({ runtime: "claude", model: "opus", effort: "high" }), PLC_REVIEW_RUNTIME: "codex" };
    expect(configuredReviewRuntime(env)).toBe("claude");
    expect(reviewRuntimeOrder(env)[0]).toBe("claude");
    expect(configuredReviewRuntime({ PLC_REVIEW_RUNTIME: "codex" })).toBe("codex");
  });
});
