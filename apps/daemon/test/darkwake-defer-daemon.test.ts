// 机器维护唤醒（DarkWake）时不开不急的系统单元（工单 #597；调查 #593）。走完整的落库路径：daemon、网关、库、调度器是真的，
// Lead 的会话是替身（fake-pi-session.ts），机器的状态由测试注入（startDaemon 的 wakeState）。
//
// 以前：11-28 夜里 Mac 合着盖反复醒来做维护，每次醒来轮询都叫 Lead 跑摘要、挂起单元的提醒、攒着的 attention。
// 现在：维护唤醒期间这几类单元先不开，记一条 scheduler.deferred，等真正醒来再开。用户的消息、到点的提醒、blocker 照常。
// 判断不出来（unknown）时和以前一样。
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { addInbox, appendEvent, createItem, createLoopbackBinding, listEvents, openDb, type Db } from "@pi-lead-child/store";
import { startDaemon } from "../src/server.js";
import type { WakeState } from "../src/power-state.js";
import { shortenDigestWait } from "./digest-wait.js";
import { fakePiLead, type FakeCall } from "./fake-pi-session.js";

let dir: string;
let dbPath: string;
let db: Db;
let daemon: Awaited<ReturnType<typeof startDaemon>> | null = null;
let wake: WakeState;

beforeEach(() => {
  dir = tempDir("plc-darkwake-");
  dbPath = join(dir, "plc.db");
  db = openDb(dbPath);
  wake = "maintenance";
  vi.stubEnv("PLC_NOTICE_POLL_MS", "20");
});

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  db.close();
  vi.unstubAllEnvs();
});

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const has = (call: FakeCall, text: string) => call.inputs.some((input) => input.includes(text));
const digestCalls = (calls: FakeCall[]) => calls.filter((call) => has(call, 'kind="digest"'));

// 上下文很小：空闲车道没有活，这里的每一次模型调用都是一次叫醒。
const fakeLead = (script: Parameters<typeof fakePiLead>[0]) => fakePiLead(script, { contextUsage: { window: 1_000, tokens: 100 } });

async function start(lead: ReturnType<typeof fakePiLead>) {
  const logs: string[] = [];
  daemon = await startDaemon({
    dataDir: dir, dbPath, sessionFactory: lead.factory as never, log: (line: string) => { logs.push(line); }, notifyDesktop: () => {},
    triageShadow: false, wakeState: () => wake,
  });
  return logs;
}

function deferrals(): Array<{ unit: string; unitId: string; reason: string }> {
  return listEvents(db, { kind: "scheduler.deferred" }).map((event) => event.payload as { unit: string; unitId: string; reason: string });
}

// 瞬时失败的重试说明：digest 级（lead-digest-batch.test.ts 里的同一种）。
function retryNotice(title: string): void {
  const itemId = createItem(db, { title, brief: "b", createdBy: "user" });
  addInbox(db, {
    itemId, severity: "attention", source: "structural", summary: `工单 #${itemId}：网络中断，30 秒后自动重试`,
    payload: { kind: "transient_retry", runId: itemId * 10, attempt: 1, limit: 5, code: "network_error" }, lossless: true,
  });
}

// 要 Lead 处理的 attention（wakeLead）：普通的系统事件，攒着交给 Lead。
function attention(title: string): void {
  addInbox(db, {
    itemId: createItem(db, { title, brief: "b", createdBy: "system" }),
    severity: "attention", source: "structural", summary: title, payload: { wakeLead: true }, lossless: true,
  });
}

function blocker(title: string): void {
  addInbox(db, {
    itemId: createItem(db, { title, brief: "b", createdBy: "system" }),
    severity: "blocker", source: "structural", summary: title, lossless: true,
  });
}

function reminderFires(title: string): void {
  const itemId = createItem(db, { title, brief: "b", createdBy: "user" });
  db.transaction(() => appendEvent(db, {
    source: "timer", kind: "timer.fired", entityKey: `reminder:${itemId}`, level: "interrupt",
    payload: { timer: "reminder", scheduledAt: new Date().toISOString(), itemId, title, wakeLead: true },
  }))();
}

// 上一次运行留下的一个挂起的单元（lead 的 scheduler/handoffs.ts 存在 lead-handoffs/<编号>/ 下）。
function suspendedUnit(goal: string): string {
  const id = "hof_darkwake01";
  const root = join(dir, "lead-handoffs", id);
  mkdirSync(root, { recursive: true });
  const at = new Date(Date.now() - 60_000).toISOString();
  writeFileSync(join(root, "package.json"), JSON.stringify({
    id, unitId: "u_darkwake01", turnId: null, createdAt: at, entry: "suspended",
    goal: { text: goal, source: "system", origin: "system:blocker", lane: 2, arrivedAt: at },
    external: false, externalSources: [], steps: [], touched: [], note: null, elapsedMs: 600_000, modelSteps: 3,
    replyTo: { turnId: null, lane: 2 },
  }));
  writeFileSync(join(root, "state.json"), JSON.stringify({ state: "suspended", reason: "handoff_timeout", wakes: 0, lane: 2, at }));
  return id;
}

describe("a maintenance wake (DarkWake)", () => {
  it("holds the digest, records the deferral once, and runs the digest when the machine really wakes", async () => {
    shortenDigestWait(db, 1);
    const lead = fakeLead(() => ({ say: "NO_REPLY" }));
    const logs = await start(lead);
    retryNotice("迁移 A");

    await pause(500);
    expect(digestCalls(lead.calls)).toEqual([]);
    expect(deferrals()).toEqual([expect.objectContaining({ unit: "digest", reason: "maintenance_wake", unitId: expect.stringMatching(/^darkwake_/u) })]);
    expect(listEvents(db, { kind: "scheduler.deferred" })[0]).toMatchObject({ level: "record", disposition: "handled_by_rule" });

    wake = "full";
    await vi.waitFor(() => expect(digestCalls(lead.calls)).toHaveLength(1), { timeout: 3_000 });
    expect(deferrals()).toHaveLength(1);
    expect(logs.some((line) => line.startsWith("[sched] darkwake.end") && line.includes("state=full"))).toBe(true);
  });

  it("holds the wake for a suspended unit until the machine really wakes", async () => {
    const id = suspendedUnit("整理一下 acme/c 的 changelog");
    const lead = fakeLead(() => ({ say: "NO_REPLY" }));
    await start(lead);

    await pause(500);
    expect(lead.calls.filter((call) => has(call, "有被打断的工作挂起了"))).toEqual([]);
    expect(deferrals().map((record) => record.unit)).toEqual(["suspended"]);

    wake = "full";
    await vi.waitFor(() => expect(lead.calls.some((call) => has(call, "有被打断的工作挂起了") && call.situation?.includes(id))).toBe(true), { timeout: 3_000 });
  });

  it("holds ordinary attention, but a blocker still wakes Lead and takes the held attention along", async () => {
    const lead = fakeLead(() => ({ say: "处理了。" }));
    await start(lead);
    attention("周报的数据源连不上了");

    await pause(500);
    expect(lead.calls.filter((call) => has(call, "周报的数据源连不上了"))).toEqual([]);
    expect(deferrals().map((record) => record.unit)).toEqual(["events"]);

    blocker("依赖升级卡住了");
    await vi.waitFor(() => expect(lead.calls.some((call) => has(call, "依赖升级卡住了") && has(call, "周报的数据源连不上了"))).toBe(true), { timeout: 2_000 });
  });

  it("still wakes Lead for a reminder that is due", async () => {
    const lead = fakeLead(() => ({ say: "提醒你：部署窗口快关了。" }));
    await start(lead);
    reminderFires("部署窗口快关了");
    await vi.waitFor(() => expect(lead.calls.some((call) => has(call, "部署窗口快关了"))).toBe(true), { timeout: 2_000 });
    expect(deferrals()).toEqual([]);
  });

  it("still answers the user's own message", async () => {
    const lead = fakeLead(() => ({ say: "在。" }));
    await start(lead);
    const owner = createLoopbackBinding(db, { name: "Mac 网页" });
    const response = await fetch(`http://127.0.0.1:${daemon!.pairedPort}/v1/chat/send`, {
      method: "POST", headers: { authorization: `Bearer ${owner.accessToken}`, "content-type": "application/json" },
      body: JSON.stringify({ id: "m1", message: "在吗" }),
    });
    expect(response.status).toBe(200);
    await vi.waitFor(() => expect(lead.calls.some((call) => has(call, "在吗"))).toBe(true), { timeout: 2_000 });
    expect(deferrals()).toEqual([]);
  });

  it("behaves as before when the state is unknown (not macOS, pmset failed)", async () => {
    wake = "unknown";
    shortenDigestWait(db, 1);
    const lead = fakeLead(() => ({ say: "NO_REPLY" }));
    await start(lead);
    retryNotice("迁移 A");
    await vi.waitFor(() => expect(digestCalls(lead.calls)).toHaveLength(1), { timeout: 3_000 });
    // 摘要先跑完再来 attention：不然那一轮的当前局面会列出摘要里的事，摘要就不单独开一轮了。
    attention("周报的数据源连不上了");
    await vi.waitFor(() => expect(lead.calls.some((call) => has(call, "周报的数据源连不上了"))).toBe(true), { timeout: 3_000 });
    expect(deferrals()).toEqual([]);
  });
});
