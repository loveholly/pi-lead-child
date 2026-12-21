// 排着的追问（2026-10-29）：Claude Code 的 child 是一次性的 `claude -p`，执行中不能插话（steering=false）。以前 Lead 的指令
// 在这时直接报错「当前 child runtime 不支持执行中 steering」，没有排队等这一轮结束再发的路（用户：「Claude code 既不支持
// steer 也不支持 followup 吗」）。现在指令记在账本上，这一轮结束以后系统续接它的会话发过去。
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { realpathSync } from "node:fs";
import { claudeSandboxTmpDir, ensureRunTempDir, runTempDir, runTempRoot } from "@pi-lead-child/core";
import { tempDir } from "@pi-lead-child/core/testing";
import { automaticReviewRequest, createDispatcher, liveChildren } from "@pi-lead-child/engine";
import type { AgentRuntime, RuntimeEvent, RuntimeHandle, RuntimeStartRequest } from "@pi-lead-child/runtime";
import { RuntimeRegistry } from "@pi-lead-child/runtime";
import { createItem, createRun, getItem, getRun, listActivities, listInbox, listRuns, openDb, transition, updateRun, type Db } from "@pi-lead-child/store";
import { createLeadTools, deliverQueuedFollowUps, runningChildren, spawnItemChild, type LeadDeps } from "../src/tools.js";

// 像 Claude Code：执行中不能插话；第一次的 Run 等 release() 才结束。
class GatedRuntime implements AgentRuntime {
  readonly id = "claude" as const;
  readonly capabilities = {
    streaming: true, steering: false, resume: true, interrupt: true, approvals: false, mcp: true, executableReadOnlyReview: true,
  };
  readonly requests: RuntimeStartRequest[] = [];
  private gate: () => void = () => {};
  private readonly gated = new Promise<void>((resolve) => { this.gate = resolve; });
  release(): void { this.gate(); }

  async start(request: RuntimeStartRequest): Promise<RuntimeHandle> {
    this.requests.push(request);
    const first = this.requests.length === 1;
    const gated = this.gated;
    async function* events(): AsyncIterable<RuntimeEvent> {
      yield { runId: request.runId, seq: 1, occurredAt: new Date().toISOString(), type: "session.updated", externalSessionId: `session-${request.runId}` };
      yield { runId: request.runId, seq: 2, occurredAt: new Date().toISOString(), type: "run.started", runtime: "claude", model: null };
      if (first) await gated;
      yield { runId: request.runId, seq: 3, occurredAt: new Date().toISOString(), type: "run.completed", exitCode: 0 };
    }
    return {
      pid: null, events: events(), interrupt: async () => {},
      wait: async () => {
        if (first) await gated;
        return { ok: true, exitCode: 0, signal: null, externalSessionId: `session-${request.runId}`, errorCode: null, errorMessage: null };
      },
    };
  }
}

let db: Db;
let deps: LeadDeps;
let runtime: GatedRuntime;
const tool = (name: string) => createLeadTools(deps).find((candidate: any) => candidate.name === name) as any;

beforeEach(() => {
  const dir = tempDir("plc-queued-follow-up-");
  process.env.PLC_DATA_DIR = dir;
  process.env.PLC_CHILD_LINGER_MS = "0";
  // 每条用例自己的执行临时目录（工单 #809）：每条用例的账本从 1 号执行开始，目录名会重复。
  vi.stubEnv("PLC_RUN_TEMP_ROOT", join(dir, "run-temp"));
  db = openDb(join(dir, "plc.db"));
  runtime = new GatedRuntime();
  deps = { db, dbPath: join(dir, "plc.db"), dataDir: dir, runtimeRegistry: new RuntimeRegistry([runtime]) };
});

describe("an instruction for a child that cannot be steered", () => {
  it("is queued while the turn runs and sent to the resumed session when the turn ends", async () => {
    const itemId = createItem(db, { title: "升级依赖", brief: "b", createdBy: "lead", runtime: "claude" });
    transition(db, { itemId, to: "active", actor: "system", reason: "start" });
    const started = JSON.parse((await tool("continue_ticket_agent").execute("t", { ticket_id: itemId, instruction: "开始做" })).content[0].text);
    await vi.waitFor(() => expect(liveChildren().get(itemId)?.streaming).toBe(true), { timeout: 10_000 });

    const queued = JSON.parse((await tool("continue_ticket_agent").execute("t", {
      ticket_id: itemId, instruction: "base 改成 master，PR 里只留升级的提交",
    })).content[0].text);
    expect(queued).toMatchObject({ mode: "queued", runId: started.runId });
    expect(runtime.requests).toHaveLength(1);

    runtime.release();
    await vi.waitFor(() => expect(runtime.requests).toHaveLength(2), { timeout: 10_000 });
    expect(runtime.requests[1]).toMatchObject({ resumeSessionId: `session-${started.runId}` });
    expect(runtime.requests[1]!.prompt).toContain("base 改成 master，PR 里只留升级的提交");
    const delivered = listActivities(db, itemId).map((row) => JSON.parse(row.payload)).filter((p) => p.decision === "agent_followup_delivered");
    expect(delivered).toHaveLength(1);
    await vi.waitFor(() => expect(runningChildren().has(itemId)).toBe(false), { timeout: 10_000 });
  }, 30_000);
});

// 工单 #657：执行者在跑时 Lead 排了一条返工意见（needs_changes=true）。这一轮交付后工单转到 review，系统把排着的指令
// 当成只读对话发出，执行者想动手被 `executor run requires stage in {ready, active, blocked}` 拒绝，指令丢了；
// 同时自动核查去核查不含这些修改的交付。现在投递时工单在 review 就走返工：指令成为返工意见，排着的核查撤掉。
// 这里用一个不能插话的 live 条目代替真的执行者：真的执行者要开 unix socket，有的沙箱不让开。
describe("a queued instruction that needs changes, when the turn delivers to review", () => {
  async function queueDuringTurn(after: "review" | "done"): Promise<{ itemId: number; reviewRequestId: number | null }> {
    const itemId = createItem(db, { title: "修列表筛选", brief: "b", createdBy: "lead", runtime: "claude" });
    transition(db, { itemId, to: "active", actor: "system", reason: "start" });
    const runId = createRun(db, { itemId, runtime: "claude" });
    updateRun(db, runId, { state: "running", externalSessionId: "session-exec" });
    liveChildren().set(itemId, { runId, streaming: true });
    try {
      const queued = JSON.parse((await tool("continue_ticket_agent").execute("t", {
        ticket_id: itemId, instruction: "空列表时也要显示筛选条", needs_changes: true,
      })).content[0].text);
      expect(queued).toMatchObject({ mode: "queued", runId });
    } finally {
      liveChildren().delete(itemId);
    }
    // 这一轮交付：工单转到 review，Run 收尾时系统排了自动核查。
    transition(db, { itemId, to: "review", actor: "child", reason: "delivered" });
    updateRun(db, runId, { state: "finished", endedAt: true });
    let reviewRequestId: number | null = null;
    if (after === "review") reviewRequestId = createDispatcher(db).request(automaticReviewRequest(itemId, runId, "claude"));
    else transition(db, { itemId, to: "done", actor: "lead", reason: "accepted" });
    // 这一轮结束：trackChild 在这时投递排着的指令。
    deliverQueuedFollowUps(deps, itemId, true);
    return { itemId, reviewRequestId };
  }

  it("sends the ticket back to rework with the instruction, and withdraws the pending review", async () => {
    const { itemId, reviewRequestId } = await queueDuringTurn("review");

    expect(getItem(db, itemId)!.stage).toBe("active");
    // 没有起只读对话。
    expect(runtime.requests).toHaveLength(0);
    expect(listRuns(db, itemId).filter((run) => run.purpose === "conversation")).toHaveLength(0);
    // 指令成为返工意见，派给执行者，续接这次交付。
    const payloads = listActivities(db, itemId).map((row) => JSON.parse(row.payload));
    const rework = payloads.find((p) => p.decision === "rework_dispatch_requested");
    expect(rework?.reason).toContain("空列表时也要显示筛选条");
    const executorRequest = db.prepare("SELECT role, state, instruction FROM dispatch_requests WHERE id=?").get(rework.dispatchRequestId) as {
      role: string; state: string; instruction: string;
    };
    expect(executorRequest).toMatchObject({ role: "executor", state: "pending" });
    expect(executorRequest.instruction).toContain("空列表时也要显示筛选条");
    expect(getItem(db, itemId)!.body).toContain("空列表时也要显示筛选条");
    // 还没开始的核查撤掉了。
    const review = db.prepare("SELECT state FROM dispatch_requests WHERE id=?").get(reviewRequestId) as { state: string };
    expect(review.state).not.toBe("pending");
    // 排着的指令记为已处理：下一轮结束时不会再发一次。
    expect(payloads.filter((p) => p.decision === "agent_followup_delivered")).toHaveLength(1);
    deliverQueuedFollowUps(deps, itemId, true);
    expect(listActivities(db, itemId).map((row) => JSON.parse(row.payload)).filter((p) => p.decision === "rework_dispatch_requested")).toHaveLength(1);
  });

  it("fails loudly and wakes Lead when the ticket can no longer run an executor", async () => {
    const { itemId } = await queueDuringTurn("done");

    expect(runtime.requests).toHaveLength(0);
    expect(listRuns(db, itemId).filter((run) => run.purpose === "conversation")).toHaveLength(0);
    expect(getItem(db, itemId)!.stage).toBe("done");
    const inbox = listInbox(db, {}).filter((row) => row.item_id === itemId);
    expect(inbox).toHaveLength(1);
    expect(inbox[0]!.summary).toContain("空列表时也要显示筛选条");
    expect(JSON.parse(inbox[0]!.payload)).toMatchObject({ kind: "agent_followup_failed", wakeLead: true });
    // 记为已处理：之后不会每一轮结束时再报一次。
    deliverQueuedFollowUps(deps, itemId, true);
    expect(listInbox(db, {}).filter((row) => row.item_id === itemId)).toHaveLength(1);
  });
});

// 2026-10-29 用户截图：Lead「找不到执行者的临时目录（它的 $TMPDIR 和我的不同）……那『半个小时』是我估的」。
// 工单 #809：每次执行有自己的临时目录（core 的 run-temp.ts），Claude Code 的 $TMPDIR 和后台输出在它下面的 claude-<uid> 里
// （2026-12-21 用 Claude Code 2.1.340 实测），不再是所有执行共用的 /private/tmp/claude-<uid>。
describe("where a Claude Code child keeps its temp files", () => {
  it("is in read_run_events, so Lead can read the child's logs instead of guessing", async () => {
    const workdir = tempDir("plc-admin-example-");
    const itemId = createItem(db, { title: "升级依赖", brief: "b", createdBy: "lead", workdir });
    const runId = createRun(db, { itemId, runtime: "claude" });
    updateRun(db, runId, { state: "running", externalSessionId: "38f8692c-e2b2" });
    const own = ensureRunTempDir({ itemId, runId }, runTempRoot(deps.dataDir))!;
    const text = (await tool("read_run_events").execute("t", { run_id: runId })).content[0].text as string;
    const root = `${own}/claude-${process.getuid!()}`;
    expect(text).toContain(`临时目录是 ${own}，只有它用`);
    expect(text).toContain(`$TMPDIR 是 ${root}`);
    // Claude Code 用工作目录的真实路径（macOS 上 /var 是 /private/var）换算目录名。
    expect(text).toContain(`${root}/${realpathSync(workdir).replace(/[^A-Za-z0-9]/g, "-")}/38f8692c-e2b2/tasks/`);
    expect(text).not.toContain(`$TMPDIR 是 ${claudeSandboxTmpDir(process.getuid!())}（`);
  });

  it("differs between two runs", async () => {
    const itemId = createItem(db, { title: "两次执行", brief: "b", createdBy: "lead" });
    const texts: string[] = [];
    for (const session of ["s-1", "s-2"]) {
      const runId = createRun(db, { itemId, runtime: "claude" });
      updateRun(db, runId, { state: "running", externalSessionId: session });
      ensureRunTempDir({ itemId, runId }, runTempRoot(deps.dataDir));
      texts.push((await tool("read_run_events").execute("t", { run_id: runId })).content[0].text as string);
    }
    const dirOf = (text: string) => /临时目录是 (\S+)，/.exec(text)?.[1];
    expect(dirOf(texts[0]!)).toBeTruthy();
    expect(dirOf(texts[0]!)).not.toBe(dirOf(texts[1]!));
  });

  it("says when the run's temp dir is gone", async () => {
    const itemId = createItem(db, { title: "早就结束了", brief: "b", createdBy: "lead" });
    const runId = createRun(db, { itemId, runtime: "claude" });
    updateRun(db, runId, { state: "finished", endedAt: true, externalSessionId: "s-old" });
    const text = (await tool("read_run_events").execute("t", { run_id: runId })).content[0].text as string;
    expect(text).toContain(`这次执行的临时目录 ${runTempDir({ itemId, runId }, runTempRoot(deps.dataDir))} 不在了`);
  });
});

// 2026-10-29 #159：用户 fetch 以后 Lead 用 spawn_child 重新开跑，开的是新会话，前面 72 分钟的上下文全丢了。
describe("starting an executor on a ticket that already has its session", () => {
  it("resumes that session instead of opening a new one", async () => {
    const itemId = createItem(db, { title: "升级依赖", brief: "b", createdBy: "lead", runtime: "claude" });
    transition(db, { itemId, to: "active", actor: "system", reason: "start" });
    const old = createRun(db, { itemId, runtime: "claude" });
    updateRun(db, old, { state: "finished", endedAt: true, externalSessionId: "session-old" });
    transition(db, { itemId, to: "blocked", actor: "child", reason: "等 fetch" });
    runtime.release();
    expect(spawnItemChild(deps, itemId, {})).toContain(`续接 Run #${old} 的会话`);
    await vi.waitFor(() => expect(runtime.requests).toHaveLength(1), { timeout: 10_000 });
    expect(runtime.requests[0]).toMatchObject({ resumeSessionId: "session-old" });
    expect(getRun(db, runtime.requests[0]!.runId)!.resumed_from_run_id).toBe(old);
    await vi.waitFor(() => expect(runningChildren().has(itemId)).toBe(false), { timeout: 10_000 });
  });

  it("opens a new session when asked to start fresh", async () => {
    const itemId = createItem(db, { title: "升级依赖", brief: "b", createdBy: "lead", runtime: "claude" });
    transition(db, { itemId, to: "active", actor: "system", reason: "start" });
    const old = createRun(db, { itemId, runtime: "claude" });
    updateRun(db, old, { state: "finished", endedAt: true, externalSessionId: "session-old" });
    runtime.release();
    spawnItemChild(deps, itemId, { freshSession: true });
    await vi.waitFor(() => expect(runtime.requests).toHaveLength(1), { timeout: 10_000 });
    expect(runtime.requests[0]!.resumeSessionId).toBeUndefined();
    await vi.waitFor(() => expect(runningChildren().has(itemId)).toBe(false), { timeout: 10_000 });
  });
});
