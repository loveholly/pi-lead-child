// 回归（工单 #716，2026-12-16）：通道派的子 agent 工单 #714（purpose=lookup）在跑，Lead 用 stop_run 停下这次执行想换模型，
// 派单器随即把工单收进 cancelled。接着 recover_ticket_run（switch_runtime）返回 queued，排了一个派发请求，挂在已取消的工单上，
// 一直 pending，永远不会开始。这里测 recoverTicketRun 的判定：
//   - 已经结束（done、cancelled）的工单不排派发请求，明确拒绝并写明下一步；工单对话照样可以重发；
//   - 子 agent 工单的 Run 不走派发队列（派发器认领不了进程内的 Run），交给调用方的 startLookup 在同一张工单上开新的 Run。
// 派单器、通道卡和 Lead 工具连起来的完整流程在 apps/daemon 的 agent-tasks.test.ts 里测。
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { createItem, createRun, getItem, openDb, transition, transitionRunState, type Db } from "@pi-lead-child/store";

import { recoverTicketRun, type LookupTarget } from "../src/coordinator/runtime-recovery.js";
import type { ModelCatalog } from "../src/model-catalog.js";

// 空目录：模型选择不核对（validateModelChoice 对未知 runtime 放行）。
const CATALOG: ModelCatalog = { refreshedAt: "2026-12-16T02:00:00.000Z", runtimes: [] };

const dbs: Db[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function freshDb(): Db {
  const db = openDb(join(tempDir("plc-recovery-terminal-"), "plc.db"));
  dbs.push(db);
  return db;
}

const dispatchRequests = (db: Db, itemId: number): number =>
  (db.prepare("SELECT COUNT(*) AS n FROM dispatch_requests WHERE item_id=?").get(itemId) as { n: number }).n;

/** 通道派的子 agent 工单：工单 active，它的 Run 在 pi 上跑，被外面停下。 */
function stoppedLookup(db: Db): { itemId: number; runId: number } {
  const itemId = createItem(db, { title: "slack 咨询：Ethan 的请求", brief: "测试", createdBy: "system", purpose: "lookup" });
  const runId = createRun(db, { itemId, role: "executor", purpose: "lookup", runtime: "pi", model: "acme/cheap-model" });
  transition(db, { itemId, to: "active", actor: "system", reason: "agent task started", runId });
  transitionRunState(db, runId, "running", { startedAt: true } as never);
  transitionRunState(db, runId, "stopped", { endedAt: true, errorMessage: "stopped by lead" });
  return { itemId, runId };
}

/** 普通的执行工单：跑过一次被停下的执行。 */
function stoppedExecution(db: Db): { itemId: number; runId: number } {
  const itemId = createItem(db, { title: "整理周报", brief: "测试", createdBy: "user" });
  const runId = createRun(db, { itemId, role: "executor", runtime: "claude", model: "sonnet" });
  transition(db, { itemId, to: "active", actor: "system", reason: "dispatch", runId });
  transitionRunState(db, runId, "running", { startedAt: true } as never);
  transitionRunState(db, runId, "stopped", { endedAt: true, errorMessage: "stopped by lead" });
  return { itemId, runId };
}

describe("recoverTicketRun on a ticket that already ended", () => {
  it("refuses a cancelled lookup ticket instead of queueing a dispatch request that never starts", () => {
    const db = freshDb();
    const { itemId, runId } = stoppedLookup(db);
    // 旧行为：派单器一停就结单。
    transition(db, { itemId, to: "cancelled", actor: "system", reason: "agent task cancelled: 工单被取消或停止", runId });
    const started: LookupTarget[] = [];
    expect(() => recoverTicketRun(db, {
      itemId, failedRunId: runId, action: "switch_runtime", runtime: "claude", model: "opus", authorityRef: "lead:test",
      catalog: CATALOG, startLookup: (target) => { started.push(target); return { runId: 0, ...target }; },
    })).toThrow(/item #\d+ is cancelled.*dispatch a new task from the card/s);
    expect(dispatchRequests(db, itemId)).toBe(0);
    expect(started).toEqual([]);
    expect(getItem(db, itemId)?.stage).toBe("cancelled");
  });

  it("refuses a cancelled execution ticket and says how to bring it back", () => {
    const db = freshDb();
    const { itemId, runId } = stoppedExecution(db);
    transition(db, { itemId, to: "cancelled", actor: "user", reason: "不要了" });
    expect(() => recoverTicketRun(db, {
      itemId, failedRunId: runId, action: "retry", authorityRef: "lead:test", catalog: CATALOG,
    })).toThrow(/item #\d+ is cancelled.*ticket_action restore/s);
    expect(dispatchRequests(db, itemId)).toBe(0);
  });

  it("refuses a done ticket and points to rework", () => {
    const db = freshDb();
    const { itemId, runId } = stoppedExecution(db);
    transition(db, { itemId, to: "review", actor: "system", reason: "delivered" });
    transition(db, { itemId, to: "done", actor: "user", reason: "accepted" });
    expect(() => recoverTicketRun(db, {
      itemId, failedRunId: runId, action: "retry", authorityRef: "lead:test", catalog: CATALOG,
    })).toThrow(/item #\d+ is done.*ticket_action rework/s);
    expect(dispatchRequests(db, itemId)).toBe(0);
  });

  it("still resends a ticket chat on a done ticket: a chat there only answers", () => {
    const db = freshDb();
    const { itemId } = stoppedExecution(db);
    transition(db, { itemId, to: "review", actor: "system", reason: "delivered" });
    transition(db, { itemId, to: "done", actor: "user", reason: "accepted" });
    const chat = createRun(db, { itemId, role: "executor", purpose: "conversation", runtime: "claude" });
    transitionRunState(db, chat, "running", { startedAt: true } as never);
    transitionRunState(db, chat, "failed", { endedAt: true, errorMessage: "model rejected" });
    const result = recoverTicketRun(db, {
      itemId, failedRunId: chat, action: "retry", authorityRef: "lead:test", catalog: CATALOG, instruction: "上周的数字是多少？",
      startConversation: () => 4242,
    });
    expect(result).toMatchObject({ status: "started", runId: 4242 });
  });
});

describe("recoverTicketRun on a stopped channel agent task", () => {
  it("starts the rerun through startLookup on the same ticket and queues no dispatch request", () => {
    const db = freshDb();
    const { itemId, runId } = stoppedLookup(db);
    const started: LookupTarget[] = [];
    const result = recoverTicketRun(db, {
      itemId, failedRunId: runId, action: "switch_runtime", runtime: "claude", model: "opus", effort: "high",
      authorityRef: "lead:user-pref", catalog: CATALOG,
      startLookup: (target) => { started.push(target); return { runId: 99, runtime: target.runtime, model: target.model, effort: target.effort }; },
    });
    expect(started).toEqual([{ runtime: "claude", model: "opus", effort: "high", instruction: null }]);
    expect(result).toMatchObject({ status: "started", runId: 99, dispatchRequestId: null, runtime: "claude", model: "opus", effort: "high" });
    expect(dispatchRequests(db, itemId)).toBe(0);
    const decisions = (db.prepare(
      "SELECT json_extract(payload, '$.decision') AS d FROM activities WHERE item_id=? AND kind='decision' ORDER BY id",
    ).all(itemId) as Array<{ d: string }>).map((row) => row.d);
    expect(decisions).toEqual(["runtime_recovery_selected", "runtime_recovery_queued"]);
  });

  it("refuses without the agent task dispatcher, instead of queueing a request the dispatcher cannot claim", () => {
    const db = freshDb();
    const { itemId, runId } = stoppedLookup(db);
    expect(() => recoverTicketRun(db, {
      itemId, failedRunId: runId, action: "switch_runtime", runtime: "claude", authorityRef: "lead:test", catalog: CATALOG,
    })).toThrow(/channel agent task.*agent task dispatcher/);
    expect(dispatchRequests(db, itemId)).toBe(0);
  });

  it("refuses runtimes that cannot run a channel agent task, and a model on pi", () => {
    const db = freshDb();
    const { itemId, runId } = stoppedLookup(db);
    const startLookup = (target: LookupTarget) => ({ runId: 1, ...target });
    expect(recoverTicketRun(db, {
      itemId, failedRunId: runId, action: "switch_runtime", runtime: "codex", authorityRef: "lead:test", catalog: CATALOG, startLookup,
    })).toMatchObject({ status: "no_candidate", reason: expect.stringContaining("only on pi or claude") });
    expect(recoverTicketRun(db, {
      itemId, failedRunId: runId, action: "retry", model: "acme/other-model", authorityRef: "lead:test", catalog: CATALOG, startLookup,
    })).toMatchObject({ status: "no_candidate", reason: expect.stringContaining("rerun it on claude") });
    expect(dispatchRequests(db, itemId)).toBe(0);
  });
});
