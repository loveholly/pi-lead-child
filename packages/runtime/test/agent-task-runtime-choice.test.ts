// 通道派的代查选 runtime（工单 #464，#501 按评审改回 pi 优先）：缺省仍是 pi，用户停用的跳过，都停用了就明确失败。
// 起因：停用 pi 以后，代查单仍然跑在 pi 上（模型走 Lead 的便宜模型配置），6 秒后因账号被停用返回 403。
import { describe, expect, it } from "vitest";
import {
  AGENT_TASK_CLAUDE_DEFAULTS, AGENT_TASK_CLAUDE_REVIEW_DEFAULTS, AGENT_TASK_RUNTIMES, AgentTaskRuntimeUnavailableError, agentTaskRuntimeChoice,
  pickAgentTaskReviewRuntime, pickAgentTaskRuntime,
} from "../src/registry.js";

describe("picking the runtime of an agent task", () => {
  it("keeps pi as the default when nothing is disabled; pi picks its own model", () => {
    expect(pickAgentTaskRuntime({}, {})).toEqual({ runtime: "pi", model: null, effort: null });
    expect(AGENT_TASK_RUNTIMES[0]).toBe("pi");
  });

  it("still uses pi when only Codex is disabled", () => {
    expect(pickAgentTaskRuntime({}, { PLC_DISABLED_RUNTIMES: "codex" }).runtime).toBe("pi");
  });

  it("never picks pi while the user has disabled it", () => {
    for (const disabled of ["pi", "pi,codex", "codex,pi"]) {
      expect(pickAgentTaskRuntime({}, { PLC_DISABLED_RUNTIMES: disabled }).runtime).toBe("claude");
    }
  });

  it("uses sonnet and medium effort on Claude Code when pi is disabled and nothing is specified", () => {
    expect(pickAgentTaskRuntime({}, { PLC_DISABLED_RUNTIMES: "pi" })).toEqual({ runtime: "claude", model: "sonnet", effort: "medium" });
    expect(AGENT_TASK_CLAUDE_DEFAULTS).toEqual({ model: "sonnet", effort: "medium" });
  });

  it("keeps an explicitly given model and effort on Claude Code", () => {
    const env = { PLC_DISABLED_RUNTIMES: "pi" };
    expect(pickAgentTaskRuntime({ model: "opus" }, env)).toEqual({ runtime: "claude", model: "opus", effort: "medium" });
    expect(pickAgentTaskRuntime({ effort: "high" }, env)).toEqual({ runtime: "claude", model: "sonnet", effort: "high" });
  });

  it("does not move to Claude Code just because it is disabled and pi is not", () => {
    expect(pickAgentTaskRuntime({ model: "opus" }, { PLC_DISABLED_RUNTIMES: "claude" })).toEqual({ runtime: "pi", model: null, effort: null });
  });

  it("fails with a clear error when no runtime is left, and names each disabled one", () => {
    const env = { PLC_DISABLED_RUNTIMES: "claude,pi" };
    expect(() => pickAgentTaskRuntime({}, env)).toThrow(AgentTaskRuntimeUnavailableError);
    expect(() => pickAgentTaskRuntime({}, env)).toThrow(/没有可用的 runtime 能跑代查.*Pi agent.*Claude Code/s);
  });

  it("does not offer Codex: its exec always carries a shell tool", () => {
    expect(AGENT_TASK_RUNTIMES).not.toContain("codex");
    expect(() => pickAgentTaskRuntime({}, { PLC_DISABLED_RUNTIMES: "claude,pi" })).toThrow(AgentTaskRuntimeUnavailableError);
  });
});

// 工单 #716：Lead 停下代查以后点名换 runtime、换模型重跑。点名的 runtime 也要过同样的停用名单。
describe("the runtime Lead names for an agent task rerun", () => {
  it("runs Claude Code with the model and effort Lead names, and its defaults otherwise", () => {
    expect(agentTaskRuntimeChoice("claude", { model: "opus", effort: "high" }, {})).toEqual({ runtime: "claude", model: "opus", effort: "high" });
    expect(agentTaskRuntimeChoice("claude", {}, {})).toEqual({ runtime: "claude", ...AGENT_TASK_CLAUDE_DEFAULTS });
  });

  it("lets pi pick its own model and refuses a model named for pi", () => {
    expect(agentTaskRuntimeChoice("pi", {}, {})).toEqual({ runtime: "pi", model: null, effort: null });
    expect(() => agentTaskRuntimeChoice("pi", { model: "acme/other" }, {})).toThrow(/不能指定模型/);
  });

  it("refuses Codex and a runtime the user disabled", () => {
    expect(() => agentTaskRuntimeChoice("codex", {}, {})).toThrow(AgentTaskRuntimeUnavailableError);
    expect(() => agentTaskRuntimeChoice("claude", { model: "opus" }, { PLC_DISABLED_RUNTIMES: "claude" })).toThrow(AgentTaskRuntimeUnavailableError);
  });
});

// 回归（工单 #773，2026-12-17）：通道派的代码评审跑在 pi 的便宜后台模型上（gemini-3.8-flash；停用 Gemini 以后是 claude-haiku-5-5），
// 主会话每次都要停下再改派 Claude Opus。代码评审和 approve 要判断力，结论会发到外面：按核查员选，不用代查的便宜模型。
describe("picking the runtime of a channel review or approve (ticket #773)", () => {
  it("uses the system reviewer, Claude Code with opus and high effort, when nothing is configured", () => {
    expect(pickAgentTaskReviewRuntime({})).toEqual({ runtime: "claude", ...AGENT_TASK_CLAUDE_REVIEW_DEFAULTS });
    expect(AGENT_TASK_CLAUDE_REVIEW_DEFAULTS).toEqual({ model: "opus", effort: "high" });
  });

  it("takes the user's default reviewer with its model and effort, and ignores the default executor", () => {
    const env = {
      PLC_DEFAULT_REVIEWER: JSON.stringify({ runtime: "claude", model: "sonnet", effort: "max" }),
      PLC_DEFAULT_EXECUTOR: JSON.stringify({ runtime: "pi", model: "magpie/gemini/gemini-3.8-flash" }),
    };
    expect(pickAgentTaskReviewRuntime(env)).toEqual({ runtime: "claude", model: "sonnet", effort: "max" });
  });

  it("uses the model the reviewer is configured with on Claude Code (PLC_CLAUDE_MODEL)", () => {
    expect(pickAgentTaskReviewRuntime({ PLC_CLAUDE_MODEL: "claude-opus-5-5" })).toEqual({ runtime: "claude", model: "claude-opus-5-5", effort: "high" });
  });

  it("hands a default pi reviewer's model to pi; without a model pi gets none (the session then uses Lead's own model)", () => {
    expect(pickAgentTaskReviewRuntime({ PLC_DEFAULT_REVIEWER: JSON.stringify({ runtime: "pi", model: "vibeproxy/claude-opus-5-5", effort: "high" }) }))
      .toEqual({ runtime: "pi", model: "vibeproxy/claude-opus-5-5", effort: "high" });
    expect(pickAgentTaskReviewRuntime({ PLC_DEFAULT_REVIEWER: JSON.stringify({ runtime: "pi" }) })).toEqual({ runtime: "pi", model: null, effort: null });
  });

  it("still skips a disabled runtime: moves to pi when Claude Code is disabled and says why", () => {
    const choice = pickAgentTaskReviewRuntime({ PLC_DISABLED_RUNTIMES: "claude" });
    expect(choice).toMatchObject({ runtime: "pi", model: null, effort: null });
    expect(choice.switched).toMatchObject({ from: "claude", fromModel: "opus", reason: expect.stringContaining("停用了 Claude Code") });
  });

  it("still skips a disabled model family: the Claude family off moves the review to pi", () => {
    const choice = pickAgentTaskReviewRuntime({ PLC_DISABLED_MODEL_FAMILIES: "claude" });
    expect(choice.runtime).toBe("pi");
    expect(choice.switched?.from).toBe("claude");
  });

  it("names why the default reviewer was not used when it cannot run a channel task (Codex)", () => {
    const choice = pickAgentTaskReviewRuntime({ PLC_DEFAULT_REVIEWER: JSON.stringify({ runtime: "codex", model: "gpt-6.2-sol", effort: "high" }) });
    expect(choice).toMatchObject({ runtime: "claude", model: "opus", effort: "high" });
    expect(choice.switched).toMatchObject({ from: "codex", fromModel: "gpt-6.2-sol", reason: expect.stringMatching(/缺省核查员.*跑不了通道派的子 agent/) });
  });

  it("follows the reviewer switch rule for a fault: takes the next healthy one, or the first one when all have faults", () => {
    const faulty = (bad: string[]) => ({ unavailable: (runtime: string) => (bad.includes(runtime) ? `${runtime} 账号已停用（故障 #3）` : null) });
    const next = pickAgentTaskReviewRuntime({}, faulty(["claude"]));
    expect(next.runtime).toBe("pi");
    expect(next.switched?.reason).toContain("claude 账号已停用（故障 #3）");
    expect(pickAgentTaskReviewRuntime({}, faulty(["claude", "pi"]))).toEqual({ runtime: "claude", ...AGENT_TASK_CLAUDE_REVIEW_DEFAULTS });
  });

  it("fails instead of falling back to the cheap model when the user blocked every reviewer", () => {
    expect(() => pickAgentTaskReviewRuntime({ PLC_DISABLED_RUNTIMES: "claude,pi" })).toThrow(AgentTaskRuntimeUnavailableError);
  });

  it("uses the reviewer defaults when Lead reruns a review on Claude Code without naming a model", () => {
    expect(agentTaskRuntimeChoice("claude", {}, {}, "reviewer")).toEqual({ runtime: "claude", ...AGENT_TASK_CLAUDE_REVIEW_DEFAULTS });
    expect(agentTaskRuntimeChoice("claude", { model: "sonnet" }, {}, "reviewer")).toEqual({ runtime: "claude", model: "sonnet", effort: "high" });
    expect(agentTaskRuntimeChoice("claude", {}, {}, "executor")).toEqual({ runtime: "claude", ...AGENT_TASK_CLAUDE_DEFAULTS });
  });
});
