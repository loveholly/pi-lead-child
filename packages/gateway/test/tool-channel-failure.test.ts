// 工单 #694 的回归测试：一次 plc 工具通道握手超时，被当成配置错误挂起了整个 Claude Code profile。
// 12-14 那次执行里 Claude Code 连 plc 超过了 30 秒，初始化消息里 plc 的状态是 failed。旧代码把它判成
// tool_channel_unavailable（runtime 作用域、需要改配置），开了 profile 级故障，所有 Claude Code 派发都挂起，
// 给人看的标题是「配置错误」。
// 现在：第一次只让这一次执行失败，内核退避重试；同一个 profile 连续失败才升级成故障；配置错照旧直接开故障。
// 经过 runItem 和真实 SQLite（Seam 1）。Claude 的输出用回放（ReplayRuntime）：失败码交给 Claude adapter 自己的分类函数，
// 和 adapter 读到 status=failed 的初始化消息时写下的失败码相同（plc-tool-channel.test.ts 检查那一段）。
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runItem } from "@pi-lead-child/engine";
import { listInbox, openDb, type Db } from "@pi-lead-child/store";
import { createItem, getItem, transition } from "@pi-lead-child/store";
import { tempDir } from "@pi-lead-child/core/testing";
import { ReplayRuntime, type RecordedRun } from "@pi-lead-child/runtime/testing";
import { readGatewayNotifications } from "../testing/gateway-reader.js";

const dbs: Db[] = [];

afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

const failedChannel = (errorCode: string, error: string): RecordedRun => ({
  runtime: "claude",
  events: [
    { type: "run.started", runtime: "claude", model: "claude-opus-5" },
    { type: "session.updated", externalSessionId: "claude-session-1" },
    { type: "run.failed", exitCode: null, errorCode, error },
  ],
});

// Claude Code 连 plc 超时：初始化消息里 plc 的状态是 failed（adapter 的 toolChannelProblem 判成 transient）。
const MISSED = failedChannel("claude_tool_channel_failed", "MCP 服务器 plc 的状态是 failed，plc 工具通道没有就绪。");
// Claude Code 拒绝了 plc 的配置（mcp_server_errors 里有 plc）。
const REJECTED = failedChannel("claude_tool_channel_unavailable", "MCP 服务器 plc 的配置无效，plc 工具通道没有就绪");
// 一次正常交接的执行：通道连上了。
const CONNECTED: RecordedRun = {
  runtime: "claude",
  events: [
    { type: "run.started", runtime: "claude", model: "claude-opus-5" },
    { type: "session.updated", externalSessionId: "claude-session-2" },
    { type: "tool.started", callId: "tu-1", name: "ticket_update", args: { status: "review" } },
    { type: "tool.completed", callId: "tu-1", name: "ticket_update", result: {} },
    {
      type: "message.completed", messageId: "m-1", role: "assistant",
      text: `PLC_OUTCOME_V1 ${JSON.stringify({ summary: "Done", changes: [], deliverables: [], validations: [] })}`,
    },
    { type: "run.completed", exitCode: 0 },
  ],
};

function setup() {
  const dir = tempDir("plc-tool-channel-failure-");
  const dbPath = join(dir, "plc.db");
  const db = openDb(dbPath);
  dbs.push(db);
  const newItem = (title: string) => {
    const itemId = createItem(db, { title, brief: "b", createdBy: "user", workdir: tempDir("plc-tcf-wd-") });
    transition(db, { itemId, to: "active", actor: "system", reason: "start" });
    return itemId;
  };
  const run = (itemId: number, recording: RecordedRun) => runItem(db, itemId, {
    dbPath, dataDir: dir, sessionDir: join(dir, "sessions", `item-${itemId}`), prompt: "work",
    runtime: new ReplayRuntime(recording), runtimeId: "claude", model: "claude-opus-5", lingerMs: 0,
  });
  return { db, newItem, run };
}

const incidents = (db: Db) => db.prepare("SELECT runtime, level, code, opened_run_id FROM runtime_incidents").all();
const unavailable = (db: Db) => db.prepare("SELECT profile_key FROM runtime_health WHERE status='unavailable'").all();
const runFailure = (db: Db, runId: number) =>
  db.prepare("SELECT state, failure_scope, failure_retry, failure_needs, failure_code FROM runs WHERE id=?").get(runId);
const retries = (db: Db, runId: number) =>
  db.prepare("SELECT trigger, not_before, backoff_attempt FROM dispatch_requests WHERE retry_of_run_id=?").all(runId) as
    Array<{ trigger: string; not_before: string | null; backoff_attempt: number | null }>;

describe("a plc tool channel that misses the handshake once", () => {
  it("fails only this attempt and retries it after a backoff, without a profile incident", async () => {
    const { db, newItem, run } = setup();
    const itemId = newItem("book the meeting room");
    const { runId } = await run(itemId, MISSED);

    expect(runFailure(db, runId)).toEqual({
      state: "failed", failure_scope: "attempt", failure_retry: "backoff", failure_needs: "none", failure_code: "tool_channel_failed",
    });
    // 不开 profile 级故障，所以其他工单派给 Claude Code 的执行不挂起。
    expect(incidents(db)).toEqual([]);
    expect(unavailable(db)).toEqual([]);
    // 退避重试：一个带「不早于」时间的重试请求。
    const [retry] = retries(db, runId);
    expect(retry).toMatchObject({ trigger: "transient-retry", backoff_attempt: 1 });
    expect(Date.parse(retry!.not_before!)).toBeGreaterThan(Date.now());
    expect(getItem(db, itemId)?.stage).toBe("active");
    // 给人看的说明按实际分类写，不说「配置错误」。
    const notes = listInbox(db, {}).map((row) => row.summary).join("\n");
    expect(notes).toContain("这次没连上 plc 工具通道");
    expect(notes).toContain("不是配置错误");
    expect(notes).not.toContain("Claude Code 配置错误");
    expect(await readGatewayNotifications(db)).toEqual([]);
  });

  it("opens a runtime incident when the same profile misses the channel twice in a row", async () => {
    const { db, newItem, run } = setup();
    const first = await run(newItem("first ticket"), MISSED);
    const second = await run(newItem("second ticket"), MISSED);

    expect(runFailure(db, first.runId)).toMatchObject({ failure_scope: "attempt", failure_code: "tool_channel_failed" });
    expect(runFailure(db, second.runId)).toEqual({
      state: "failed", failure_scope: "runtime", failure_retry: "never", failure_needs: "config", failure_code: "tool_channel_unavailable",
    });
    expect(incidents(db)).toEqual([{ runtime: "claude", level: "profile", code: "tool_channel_unavailable", opened_run_id: second.runId }]);
    const { evidence } = db.prepare("SELECT evidence FROM runtime_incidents").get() as { evidence: string };
    expect(evidence).toContain("连续 2 次");
  });

  it("does not count a miss before a run that connected", async () => {
    const { db, newItem, run } = setup();
    const missed = await run(newItem("missed"), MISSED);
    const connected = await run(newItem("connected"), CONNECTED);
    const missedAgain = await run(newItem("missed again"), MISSED);

    expect(runFailure(db, missed.runId)).toMatchObject({ failure_code: "tool_channel_failed" });
    expect(runFailure(db, connected.runId)).toMatchObject({ state: "finished", failure_code: null });
    // 中间那次连上了，所以这不是连续失败：仍然只是这一次没连上。
    expect(runFailure(db, missedAgain.runId)).toMatchObject({ failure_scope: "attempt", failure_code: "tool_channel_failed" });
    expect(incidents(db)).toEqual([]);
  });
});

describe("a plc tool channel whose configuration Claude rejected", () => {
  it("still opens a runtime incident at once", async () => {
    const { db, newItem, run } = setup();
    const { runId } = await run(newItem("rejected"), REJECTED);

    expect(runFailure(db, runId)).toEqual({
      state: "failed", failure_scope: "runtime", failure_retry: "never", failure_needs: "config", failure_code: "tool_channel_unavailable",
    });
    expect(incidents(db)).toEqual([{ runtime: "claude", level: "profile", code: "tool_channel_unavailable", opened_run_id: runId }]);
    expect(retries(db, runId).map((retry) => retry.trigger)).toEqual(["runtime-health-retry"]);
  });
});
