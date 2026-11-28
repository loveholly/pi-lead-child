// 2026-11-28 14:36 到 11-29 01:06 的夜里（工单 #593 的调查，#594 修），人和原文换成编造的。Mac 合盖，DarkWake 期间 Lead 系统单元的
// 模型请求拿到 HTTP 200 以后一个字都不回：
//   · 这一步一直挂着，只能等就地预算的红线停下，再交接、挂起，挂起的单元越积越多；
//   · 一个字都没出的一轮走成功的分支（turnSucceeded），回合记录和健康状态显示一切正常。
// 现在：首字超时以 stage_timeout 中止这一段，按模型失败收尾（不交接、不挂起，系统回合不落成，事件按退避再试）；
// 首字超时没赶上、被红线停下的空单元也记成失败，read_lead_turns 和顶栏的健康状态都看得到。
// daemon、网关、store、调度器都是真的；Lead 的会话是替身（fake-pi-session.ts），它不跑真的 scheduler extension：
// 首字超时由脚本代 extension 交给调度器（deps().scheduler.stageTimeout，extension 怎样在醒着等过门槛时调它，
// 见 lead 包的 model-no-response.test.ts 和 scheduler-model-slow-session.test.ts）。时间按比例缩短。
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { addInbox, createItem, createLoopbackBinding, openDb, type Db } from "@pi-lead-child/store";
import { startDaemon } from "../src/server.js";
import { fakePiLead, type FakeCall, type FakeReply } from "./fake-pi-session.js";

let dir: string;
let dbPath: string;
let db: Db;
let daemon: Awaited<ReturnType<typeof startDaemon>> | null = null;

beforeEach(() => {
  dir = tempDir("plc-lead-no-output-");
  dbPath = join(dir, "plc.db");
  process.env.PLC_DATA_DIR = dir;
  db = openDb(dbPath);
  vi.stubEnv("PLC_NOTICE_POLL_MS", "20");
  // 失败的一轮 1.5 秒以后再叫醒：中间先看健康状态。
  vi.stubEnv("PLC_LEAD_WAKE_RETRY_MS", "1500");
  vi.stubEnv("PLC_LEAD_OVERFLOW_TOOL_CALLS", "100");
  vi.stubEnv("PLC_LEAD_IDLE_GRACE_MS", "600000");
});

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  db.close();
  vi.unstubAllEnvs();
});

const never = new Promise<void>(() => {});
const has = (call: FakeCall, text: string) => call.inputs.some((input) => input.includes(text));
const RED = 'kind="red_line"';

async function boot(script: (call: FakeCall, deps: () => any) => FakeReply | Promise<FakeReply>) {
  const logs: string[] = [];
  let lead!: ReturnType<typeof fakePiLead>;
  lead = fakePiLead((call) => script(call, () => lead.deps()));
  daemon = await startDaemon({
    dataDir: dir, dbPath, log: (line: string) => { logs.push(line); }, notifyDesktop: () => {}, triageShadow: false,
    sessionFactory: lead.factory as never,
  });
  const owner = createLoopbackBinding(db, { name: "Mac 网页" });
  const health = async () => {
    const response = await fetch(`http://127.0.0.1:${daemon!.pairedPort}/v1/overview?include=lead`, {
      headers: { authorization: `Bearer ${owner.accessToken}` },
    });
    return (await response.json() as any).lead as { state: string; detail: string | null; failures: number };
  };
  const systemTurns = () => db.prepare("SELECT state, error, origin_kind FROM channel_turns WHERE origin_kind LIKE 'system%' ORDER BY created_at")
    .all() as Array<{ state: string; error: string | null; origin_kind: string }>;
  return { lead, logs, health, systemTurns };
}

function blocker(title: string): void {
  addInbox(db, {
    itemId: createItem(db, { title, brief: "b", createdBy: "system" }),
    severity: "blocker", source: "structural", summary: title, lossless: true,
  });
}

const unitEnds = (logs: string[]) => logs.filter((line) => line.startsWith("[sched] unit.end "));
const suspended = (logs: string[]) => logs.filter((line) => line.startsWith("[sched] suspend ") || /decision=suspend\b/u.test(line));

describe("a system unit whose model sends 200 and then nothing", () => {
  it("stops it with stage_timeout and fails the turn: no hand-off, no suspended unit, the event comes back after the backoff", async () => {
    // 就地预算很远：这一次是首字超时先到（缺省 120 秒的门槛比 150 秒的红线短）。
    vi.stubEnv("PLC_LEAD_OVERFLOW_MS", "600000");
    vi.stubEnv("PLC_LEAD_RED_LINE_MS", "600000");
    blocker("发布流水线红了");
    let silent = true;
    const { lead, logs, health, systemTurns } = await boot((call, deps) => {
      if (silent && has(call, "发布流水线红了")) {
        silent = false;
        // 真的 extension 醒着等过首字门槛时做的事：交给调度器。
        setTimeout(() => deps().scheduler.stageTimeout({ stage: "B2", waitedMs: 120_000, thresholdMs: 120_000 }), 50);
        return { say: [never] };
      }
      return { say: "看过了，流水线在重跑。" };
    });

    await vi.waitFor(() => expect(unitEnds(logs).length).toBeGreaterThanOrEqual(1), { timeout: 5_000 });
    const firstEnd = unitEnds(logs)[0]!;
    expect(firstEnd).toMatch(/outcome=failed/u);
    expect(firstEnd).toMatch(/aborts=stage_timeout:B2/u);
    expect(logs.some((line) => /^\[sched\] decide .*decision=stage_timeout/u.test(line))).toBe(true);
    // 不交接、不挂起：以前这一步挂到红线，叫 Lead 交接，窗口到时挂起。
    expect(lead.calls.filter((call) => has(call, RED))).toEqual([]);
    expect(suspended(logs)).toEqual([]);
    // 系统回合不落成；健康状态记了一次「模型无响应」（read_lead_turns 读的也是它）。
    expect(systemTurns()).toEqual([]);
    expect(await health()).toMatchObject({ state: "degraded", detail: expect.stringContaining("The model did not respond: no output 120 s after the request") });
    expect(logs.some((line) => line.startsWith("turn error: ") && line.includes("(model_no_response, stage_timeout:B2"))).toBe(true);

    // 事件没有算处理过：按退避再叫醒 Lead，同一件事再交给它一次。
    await vi.waitFor(() => expect(lead.calls.filter((call) => has(call, "发布流水线红了"))).toHaveLength(2), { timeout: 8_000 });
    await vi.waitFor(() => expect(unitEnds(logs).some((line) => /outcome=answered/u.test(line))).toBe(true), { timeout: 5_000 });
    expect(await health()).toMatchObject({ state: "online" });
  }, 30_000);
});

describe("a system unit that the red line stops before it said one word", () => {
  it("records the turn as failed, visible in the turn record and the health state, and does not suspend it", async () => {
    // 首字超时没赶上（例如门槛设得比就地预算长）：红线先停下这一轮，交接这一段模型也不出字。
    vi.stubEnv("PLC_LEAD_OVERFLOW_MS", "150");
    vi.stubEnv("PLC_LEAD_RED_LINE_MS", "300");
    vi.stubEnv("PLC_LEAD_HANDOFF_MS", "300");
    blocker("证书快过期了");
    let silent = true;
    const { lead, logs, health, systemTurns } = await boot((call) => {
      if (silent && (has(call, "证书快过期了") || has(call, RED))) {
        if (has(call, RED)) silent = false;
        return { say: [never] };
      }
      return { say: "证书的续期提醒设好了。" };
    });

    await vi.waitFor(() => expect(unitEnds(logs).length).toBeGreaterThanOrEqual(1), { timeout: 8_000 });
    const firstEnd = unitEnds(logs)[0]!;
    // 以前：outcome=answered，turnSucceeded 清掉了模型切换的失败数，系统回合不留痕迹，顶栏是绿的，单元挂起。
    expect(firstEnd).toMatch(/outcome=failed/u);
    expect(firstEnd).toMatch(/aborts=budget,handoff_timeout/u);
    expect(suspended(logs)).toEqual([]);
    expect(logs.some((line) => /decision=no_suspend reason=empty_unit/u.test(line))).toBe(true);
    // read_lead_turns 读 channel_turns：这一轮落成一轮失败，原因写「模型无响应」（界面缺省是英文，docs/i18n.md）。
    expect(systemTurns()).toEqual([expect.objectContaining({ state: "failed", error: expect.stringContaining("The model did not respond") })]);
    expect(await health()).toMatchObject({ state: "degraded", detail: expect.stringContaining("(model_no_response, red_line)") });

    // 事件没有算处理过：按退避再交给 Lead。
    await vi.waitFor(() => expect(lead.calls.filter((call) => has(call, "证书快过期了")).length).toBeGreaterThanOrEqual(2), { timeout: 8_000 });
    await vi.waitFor(() => expect(unitEnds(logs).some((line) => /outcome=answered/u.test(line))).toBe(true), { timeout: 5_000 });
  }, 30_000);
});
