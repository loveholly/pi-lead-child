// 工单 #937：一张工单上连发 4 条指令，执行者每答一次对话就另排一条执行，四条几乎一样；第一条跑完，第二条马上被拉起。
// 停下工单以后约 3 秒，第三条又被拉起，停了 3 次才清完。
//   - 停下工单：还没开始的派发和追问都作废，工单停在待开始，派发器不再拉起执行。
//   - 已经排着执行时，新的执行续接并进去，只剩一条派发，带着每一条指令。
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import {
  addActivity, createItem, createRun, getItem, getRun, listActivities, listRuns, openDb, transition, updateRun, type Db,
} from "@pi-lead-child/store";
import { createAgentToolHandlers } from "../src/agent-tools/definitions.js";
import { liveChildren } from "../src/children/manager.js";
import { createDispatcher, type DispatchClaim, type DispatchRequestInput } from "../src/coordinator/dispatch.js";
import { queuedFollowUps, queueFollowUp } from "../src/coordinator/queued-follow-ups.js";
import { createOrchestrator } from "../src/pipeline/orchestrator.js";
import { runTicketAction } from "../src/ticket-actions/index.js";

let db: Db;
beforeEach(() => {
  db = openDb(join(tempDir("plc-stop-merge-"), "plc.db"));
  liveChildren().clear();
});

function activeTicket(): number {
  const itemId = createItem(db, { title: "跑用例", brief: "b", createdBy: "lead", runtime: "codex" });
  transition(db, { itemId, to: "active", actor: "system", reason: "start" });
  return itemId;
}

const requests = (itemId: number) => db.prepare(
  "SELECT id, role, state, runtime, resume_from_run_id AS resume, instruction, plan_revision AS plan FROM dispatch_requests WHERE item_id=? ORDER BY id",
).all(itemId) as Array<{ id: number; role: string; state: string; runtime: string; resume: number | null; instruction: string | null; plan: number | null }>;
const pending = (itemId: number) => requests(itemId).filter((row) => row.state === "pending");
const decisions = (itemId: number, decision: string) => listActivities(db, itemId)
  .map((row) => ({ actor: row.actor, ...JSON.parse(row.payload) })).filter((row) => row.decision === decision);

// Lead 发一条指令，执行者在工单对话里答完，并请系统接着执行（activate_ticket_run）。
async function converse(itemId: number, instruction: string, finish = true): Promise<{ runId: number; result: any }> {
  const runId = createRun(db, { itemId, purpose: "conversation", runtime: "codex" });
  updateRun(db, runId, { state: "running", externalSessionId: `session-${runId}`, sessionId: `session-${runId}` });
  addActivity(db, { itemId, runId, actor: "lead", kind: "comment", payload: { content: instruction, route: "ticket_agent_resume" } });
  const result = await createAgentToolHandlers({ db, itemId, runId }).call("activate_ticket_run", {
    mode: "execution", instruction, reason: "Lead 要求接着执行",
  });
  if (finish) updateRun(db, runId, { state: "finished", endedAt: true });
  return { runId, result };
}

function orchestrator() {
  const claims: DispatchClaim[] = [];
  const engine = createOrchestrator(db, {
    onDispatch: async (claim: DispatchClaim) => {
      claims.push(claim);
      updateRun(db, claim.runId, { state: "running" });
    },
  });
  return { claims, tick: () => engine.tick() };
}

function continuation(itemId: number, key: string, extra: Partial<DispatchRequestInput> = {}): number {
  const source = createRun(db, { itemId, purpose: "conversation", runtime: "codex" });
  updateRun(db, source, { state: "finished", endedAt: true });
  return createDispatcher(db).request({
    itemId, role: "executor", purpose: "execution", resumeFromRunId: source, instruction: key,
    trigger: "ticket-agent-continuation", idempotencyKey: key, ...extra,
  });
}

describe("stopping a ticket with queued work (#937)", () => {
  it("regression: one stop voids the queued dispatches, and later ticks start nothing", async () => {
    const itemId = activeTicket();
    const dispatcher = createDispatcher(db);
    // 直接写三条互不合并的派发（没有续接来源），和停下前就排着多条的老数据一样。
    for (const n of [1, 2, 3]) {
      dispatcher.request({ itemId, role: "executor", purpose: "execution", instruction: `第 ${n} 轮`, trigger: "lead", idempotencyKey: `round-${n}` });
    }
    const { claims, tick } = orchestrator();
    await tick();
    expect(claims).toHaveLength(1);

    const { result } = await runTicketAction(db, { itemId, action: "stop", caller: { kind: "lead", turnId: null }, reason: "重复的执行" });

    expect(result).toMatchObject({ stoppedRuns: 1, cancelledDispatches: 2, stage: "ready" });
    for (let i = 0; i < 3; i++) await tick();
    expect(claims).toHaveLength(1);
    expect(getItem(db, itemId)!.stage).toBe("ready");
    expect(pending(itemId)).toEqual([]);
    expect(decisions(itemId, "dispatch_requests_cancelled_by_stop")).toMatchObject([
      { actor: "lead", reason: "重复的执行", dispatchRequests: [{ trigger: "lead" }, { trigger: "lead" }] },
    ]);
  });

  it("claims nothing while the stopped process is still exiting", async () => {
    const itemId = activeTicket();
    const dispatcher = createDispatcher(db);
    const runId = createRun(db, { itemId, runtime: "codex" });
    updateRun(db, runId, { state: "running" });
    dispatcher.request({ itemId, role: "executor", purpose: "execution", trigger: "lead", idempotencyKey: "next" });
    let duringKill: unknown = "not called";
    liveChildren().set(itemId, {
      runId, streaming: true, handle: { interrupt: async () => { duringKill = dispatcher.claimNext(); } },
    } as never);
    await runTicketAction(db, { itemId, action: "stop", caller: { kind: "lead", turnId: null }, reason: "停" });
    expect(duringKill).toBeNull();
    expect(getItem(db, itemId)!.stage).toBe("ready");
  });

  it("voids a dispatch whose start was refused and that is about to go back to the queue", async () => {
    const itemId = activeTicket();
    const dispatcher = createDispatcher(db);
    dispatcher.request({ itemId, role: "executor", purpose: "execution", trigger: "lead", idempotencyKey: "refused" });
    const claim = dispatcher.claimNext()!;
    dispatcher.markStarted(claim);
    updateRun(db, claim.runId, { state: "stopped", endedAt: true, errorCode: "run_start_refused", errorMessage: "live runtime" });
    await runTicketAction(db, { itemId, action: "stop", caller: { kind: "lead", turnId: null }, reason: "停" });
    const { claims, tick } = orchestrator();
    await tick();
    expect(claims).toEqual([]);
    expect(requests(itemId).map((row) => row.state)).toEqual(["cancelled"]);
  });

  it("voids the follow-ups Lead queued behind the run, and returns their text", async () => {
    const itemId = activeTicket();
    const runId = createRun(db, { itemId, runtime: "codex" });
    updateRun(db, runId, { state: "running" });
    queueFollowUp(db, itemId, runId, "再补一张截图");
    const { result } = await runTicketAction(db, { itemId, action: "stop", caller: { kind: "lead", turnId: null }, reason: "停" });
    expect(result).toMatchObject({ droppedFollowUps: ["再补一张截图"] });
    expect(queuedFollowUps(db, itemId)).toEqual([]);
    expect(decisions(itemId, "agent_followup_undeliverable")).toMatchObject([{ cause: "ticket_stopped", instructions: ["再补一张截图"] }]);
  });

  it("can stop a ready ticket that has queued work, but not one without it", async () => {
    const itemId = createItem(db, { title: "待开始", brief: "b", createdBy: "lead", runtime: "codex" });
    const stop = () => runTicketAction(db, { itemId, action: "stop", caller: { kind: "lead", turnId: null }, reason: "先不跑" });
    await expect(stop()).rejects.toMatchObject({ code: "unavailable" });
    continuation(itemId, "a");
    expect((await stop()).result).toMatchObject({ stoppedRuns: 0, cancelledDispatches: 1, stage: "ready" });
    expect(createDispatcher(db).claimNext()).toBeNull();
  });

  it("lets the same work be queued again after the stop", async () => {
    const itemId = activeTicket();
    const input: DispatchRequestInput = { itemId, role: "executor", purpose: "execution", trigger: "spawn-suspended", idempotencyKey: "spawn:incident:1" };
    const first = createDispatcher(db).request(input);
    await runTicketAction(db, { itemId, action: "stop", caller: { kind: "lead", turnId: null }, reason: "停" });
    const second = createDispatcher(db).request(input);
    expect(second).not.toBe(first);
    expect(createDispatcher(db).claimNext()).toMatchObject({ requestId: second });
  });
});

describe("execution continuations on a ticket that already has a queued one (#937)", () => {
  it("regression: four instructions leave one dispatch that carries all of them, and run once", async () => {
    const itemId = activeTicket();
    const texts = ["跑 V-001", "跑 V-003", "V-010 用选项 1", "范围只有这一批"];
    let last: Awaited<ReturnType<typeof converse>> | undefined;
    for (const text of texts) {
      last = await converse(itemId, text);
      expect(pending(itemId)).toHaveLength(1);
    }
    const [queued] = pending(itemId);
    expect(queued).toMatchObject({ id: last!.result.dispatch_request_id, resume: last!.runId });
    const positions = texts.map((text) => queued!.instruction!.indexOf(text));
    expect(positions.every((at) => at >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    // 再合并时从原文重排，不把合并过的整段又套一层。
    expect(queued!.instruction!.match(/这次执行合并了/g)).toHaveLength(1);
    expect(last!.result.merged_dispatch_request_ids).toHaveLength(1);
    const merges = decisions(itemId, "dispatch_requests_merged");
    expect(merges).toHaveLength(3);
    expect(merges.at(-1)).toMatchObject({ dispatchRequestId: queued!.id, instructions: texts });

    const { claims, tick } = orchestrator();
    await tick();
    updateRun(db, claims[0]!.runId, { state: "finished", endedAt: true });
    for (let i = 0; i < 3; i++) await tick();
    expect(claims).toHaveLength(1);
    expect(listRuns(db, itemId).filter((run) => run.purpose === "execution")).toHaveLength(1);
  });

  it("keeps a replayed activation idempotent, and an identical instruction once", async () => {
    const itemId = activeTicket();
    await converse(itemId, "跑用例");
    const { runId, result } = await converse(itemId, "跑用例", false);
    const replay: any = await createAgentToolHandlers({ db, itemId, runId }).call("activate_ticket_run", {
      mode: "execution", instruction: "跑用例", reason: "again",
    });
    expect(replay.dispatch_request_id).toBe(result.dispatch_request_id);
    expect(pending(itemId)).toMatchObject([{ instruction: "跑用例" }]);
  });

  it("does not merge into an execution that already started, a review, or another ticket", async () => {
    const itemId = activeTicket();
    const other = activeTicket();
    continuation(itemId, "started");
    const claim = createDispatcher(db).claimNext()!;
    createDispatcher(db).markStarted(claim);
    continuation(other, "other");
    createDispatcher(db).request({ itemId, role: "reviewer", purpose: "review", runtime: "claude", trigger: "lead", idempotencyKey: "review" });
    continuation(itemId, "next");
    expect(requests(itemId).map((row) => [row.role, row.state])).toEqual([["executor", "claimed"], ["reviewer", "pending"], ["executor", "pending"]]
      .map(([role, state]) => [role, state === "claimed" ? "started" : state]));
    expect(pending(other)).toHaveLength(1);
    expect(getRun(db, claim.runId)!.state).toBe("starting");
  });

  it("keeps the executor chosen for the queued work, unless that work is suspended", () => {
    const itemId = activeTicket();
    const first = continuation(itemId, "a", { runtime: "claude" });
    continuation(itemId, "b", { runtime: "codex", targetInherited: true });
    expect(pending(itemId)).toMatchObject([{ runtime: "claude" }]);
    expect(requests(itemId)[0]).toMatchObject({ id: first, state: "cancelled" });
    db.prepare("UPDATE dispatch_requests SET suspended_reason='故障' WHERE state='pending'").run();
    continuation(itemId, "c", { runtime: "codex", targetInherited: true });
    expect(pending(itemId)).toMatchObject([{ runtime: "codex" }]);
  });

  it("keeps the plan gate of the queued work", () => {
    const parent = activeTicket();
    const itemId = activeTicket();
    createDispatcher(db).request({
      itemId, role: "executor", purpose: "execution", trigger: "plan", idempotencyKey: "plan", planOwnerItemId: parent, planRevision: 3,
    });
    continuation(itemId, "a");
    expect(pending(itemId)).toMatchObject([{ plan: 3 }]);
  });
});
