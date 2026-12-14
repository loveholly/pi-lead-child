// 工单 #694：plc 工具通道「这一次没连上」和「配置错」分开。这里是决策边界的单元测试：
// 分类、连续失败的升级、给人看的文字、启动 Claude Code 时的握手时限。经过 runItem 的整条链路见 gateway 的 tool-channel-failure.test.ts。
import { describe, expect, it } from "vitest";
import {
  CLAUDE_MCP_HANDSHAKE_TIMEOUT_MS, classifyClaudeFailure, escalateToolChannelFailure, failureNextStep, healthIncidentNextStep,
  healthLevel, kernelRetriesTransient, mcpHandshakeEnv, probesToolChannel, runtimeFailureTitle, TOOL_CHANNEL_ESCALATION_RUNS,
  typedFailure,
} from "../src/index.js";

const missed = () => classifyClaudeFailure({ errorCode: "claude_tool_channel_failed", message: "MCP 服务器 plc 的状态是 failed" });
const rejected = () => classifyClaudeFailure({ errorCode: "claude_tool_channel_unavailable", message: "MCP 服务器 plc 的配置无效" });

describe("a plc tool channel that missed the handshake", () => {
  it("is a failure of this attempt that the kernel retries after a backoff, not a ledger incident", () => {
    const failure = missed();
    expect(failure).toMatchObject({ scope: "attempt", retry: "backoff", needs: "none", code: "tool_channel_failed" });
    expect(healthLevel(failure)).toBeNull();
    expect(kernelRetriesTransient(failure, "execution")).toBe(true);
  });

  it("stays a configuration problem when Claude rejected the plc configuration", () => {
    const failure = rejected();
    expect(failure).toMatchObject({ scope: "runtime", retry: "never", needs: "config", code: "tool_channel_unavailable" });
    expect(healthLevel(failure)).toBe("profile");
  });
});

describe("escalating repeated misses", () => {
  it("escalates only when the profile's previous runs also missed the channel", () => {
    expect(TOOL_CHANNEL_ESCALATION_RUNS).toBe(2);
    expect(escalateToolChannelFailure(missed(), [])).toMatchObject({ code: "tool_channel_failed" });
    expect(escalateToolChannelFailure(missed(), [null, "tool_channel_failed"])).toMatchObject({ code: "tool_channel_failed" });
    expect(escalateToolChannelFailure(missed(), ["network_error"])).toMatchObject({ code: "tool_channel_failed" });
    const escalated = escalateToolChannelFailure(missed(), ["tool_channel_failed"]);
    expect(escalated).toMatchObject({ scope: "runtime", retry: "never", needs: "config", code: "tool_channel_unavailable" });
    expect(escalated.evidence).toContain("连续 2 次");
    expect(escalated.evidence).toContain("MCP 服务器 plc 的状态是 failed");
    // 上一次已经是故障（例如它自己就是升级过的）也算连续。
    expect(escalateToolChannelFailure(missed(), ["tool_channel_unavailable"])).toMatchObject({ code: "tool_channel_unavailable" });
  });

  it("leaves every other failure as it is", () => {
    const other = typedFailure("network_error", { errorCode: "x", message: "connection reset" });
    expect(escalateToolChannelFailure(other, ["tool_channel_failed"])).toBe(other);
    expect(escalateToolChannelFailure(rejected(), [])).toMatchObject({ code: "tool_channel_unavailable" });
  });
});

describe("what the user reads", () => {
  it("does not call a missed handshake a configuration error", () => {
    const failure = missed();
    expect(runtimeFailureTitle("claude", failure)).toBe("Claude Code 这次没连上 plc 工具通道");
    const next = failureNextStep("claude", failure, {
      kind: "retry", attempt: 1, limit: 5, notBefore: new Date().toISOString(), resume: false,
    });
    expect(next).toContain("不是配置错误");
    expect(next).toContain("连续 2 次");
  });

  it("names the tool channel instead of a configuration error for the incident", () => {
    const failure = rejected();
    expect(runtimeFailureTitle("claude", failure)).toBe("Claude Code 连不上 plc 工具通道");
    expect(runtimeFailureTitle("claude", failure)).not.toContain("配置错误");
    expect(healthIncidentNextStep("claude", failure)).toContain("连续几次握手都没成功");
  });
});

describe("the recheck of a tool channel incident", () => {
  it("starts the channel only for tool channel incidents", () => {
    expect(probesToolChannel({ code: "tool_channel_unavailable" })).toBe(true);
    expect(probesToolChannel({ code: "auth_required" })).toBe(false);
  });
});

describe("the MCP handshake limit for Claude Code", () => {
  it("raises MCP_TIMEOUT to 120 seconds unless the user set it", () => {
    expect(CLAUDE_MCP_HANDSHAKE_TIMEOUT_MS).toBe(120_000);
    expect(mcpHandshakeEnv({})).toEqual({ MCP_TIMEOUT: "120000" });
    expect(mcpHandshakeEnv({ MCP_TIMEOUT: "45000" })).toEqual({});
  });
});
