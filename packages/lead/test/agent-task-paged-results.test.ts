// 大的工具结果分段读完（工单 #647）：以前超过 3 万字的结果直接截断，评审大 PR 的子 agent 只拿到 diff 的开头，交回了半截评审。
// 现在连接中心最多取 maxFetchChars，子 agent 按 result_offset 一段一段读，不再调一次连接；快到时长上限时提醒它交已有进展。
import { describe, expect, it } from "vitest";
import { AGENT_TASK_MAX_DURATION_MS_BY_INTENT, agentTaskWrapUpMs } from "../src/agent-task/runtime.js";
import { agentTaskSystemPrompt } from "../src/agent-task/prompt.js";
import { createAgentTaskTools, type AgentTaskConnections } from "../src/agent-task/tools.js";

const DIFF = Array.from({ length: 1_000 }, (_, index) => `+ line ${String(index).padStart(4, "0")}`).join("\n");

function fakeConnections(text: string, truncated = false) {
  const calls: Array<{ maxChars?: number }> = [];
  const connections: AgentTaskConnections = {
    search: async () => [],
    call: async (_runId, input) => {
      calls.push(input.maxChars !== undefined ? { maxChars: input.maxChars } : {});
      return { text, truncated, isError: false };
    },
    grant: () => null,
    reads: () => ({ files: [], diffLines: [] }),
  };
  return { connections, calls };
}

type Exec = (id: string, params: unknown, signal?: AbortSignal) => Promise<{ content: Array<{ text: string }> }>;
function callTool(tools: ReturnType<typeof createAgentTaskTools>["tools"]): (params: Record<string, unknown>) => Promise<string> {
  const tool = tools.find((entry) => entry.name === "call_connection_tool")!;
  return async (params) => (await (tool.execute as unknown as Exec)("t", params)).content[0]!.text;
}

const args = { connection: "github", tool: "get_pull_request_diff", arguments: { owner: "Acme", repo: "x", pullNumber: 7 } };

describe("reading a large tool result in parts", () => {
  it("gives the first part with the total and the next offset, and asks the hub for the large fetch size", async () => {
    const { connections, calls } = fakeConnections(DIFF);
    const { tools } = createAgentTaskTools({ runId: 1, connections, limits: { maxResultChars: 4_000, maxFetchChars: 50_000 } });
    const first = await callTool(tools)(args);
    expect(first).toContain(`结果共 ${DIFF.length} 字，这里是第 0–4000 字`);
    expect(first).toContain("result_offset=4000");
    expect(first).toContain("+ line 0000");
    expect(first).not.toContain("+ line 0999");
    expect(calls).toEqual([{ maxChars: 50_000 }]);
  });

  it("reads the rest by result_offset from the kept result, without calling the connection again", async () => {
    const { connections, calls } = fakeConnections(DIFF);
    const { tools } = createAgentTaskTools({ runId: 1, connections, limits: { maxResultChars: 4_000 } });
    const read = callTool(tools);
    let offset = 0;
    let seen = "";
    for (let round = 0; round < 10 && offset < DIFF.length; round += 1) {
      const part = await read({ ...args, ...(offset ? { result_offset: offset } : {}) });
      seen += part;
      const next = /result_offset=(\d+)/.exec(part);
      offset = next ? Number(next[1]) : DIFF.length;
    }
    expect(seen).toContain("+ line 0999");
    expect(calls).toHaveLength(1);
  });

  it("says when the source returned more than the fetch limit, so the agent reads by file instead", async () => {
    const { connections } = fakeConnections("x".repeat(1_000), true);
    const { tools } = createAgentTaskTools({ runId: 1, connections, limits: { maxResultChars: 4_000, maxFetchChars: 1_000 } });
    expect(await callTool(tools)(args)).toContain("后面的没有取到：改成按文件或分页读");
  });

  it("keeps a short result as it was", async () => {
    const { connections } = fakeConnections("short");
    const { tools } = createAgentTaskTools({ runId: 1, connections });
    const text = await callTool(tools)(args);
    expect(text).not.toContain("结果共");
    expect(text).toContain("short");
  });
});

describe("the time limit of an agent task", () => {
  it("gives reviews and approvals 30 minutes and questions 15", () => {
    expect(AGENT_TASK_MAX_DURATION_MS_BY_INTENT).toEqual({
      code_review: 30 * 60_000, approve: 30 * 60_000, knowledge: 15 * 60_000, progress: 15 * 60_000,
    });
    expect(agentTaskWrapUpMs(30 * 60_000)).toBe(5 * 60_000);
    expect(agentTaskWrapUpMs(15 * 60_000)).toBe(3 * 60_000);
    expect(agentTaskWrapUpMs(1_000)).toBe(60_000);
  });

  it("reminds the agent once to hand in its progress when the limit is near", async () => {
    const { connections } = fakeConnections("ok");
    let left = 10 * 60_000;
    const { tools } = createAgentTaskTools({ runId: 1, connections, remainingMs: () => left, wrapUpMs: 5 * 60_000 });
    const read = callTool(tools);
    expect(await read(args)).not.toContain("时长上限");
    left = 4 * 60_000;
    expect(await read(args)).toContain("离时长上限只剩大约 4 分钟");
    expect(await read(args)).not.toContain("时长上限");
  });

  it("tells the agent how to read in parts and how long it has", () => {
    const prompt = agentTaskSystemPrompt({ ownerName: "Leo", intent: "approve", grantLabels: [], maxDurationMinutes: 30 });
    expect(prompt).toContain("result_offset");
    expect(prompt).toContain("这次运行最长 30 分钟");
  });
});
