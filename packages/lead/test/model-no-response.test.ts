// 回放：2026-11-28 14:36 到 11-29 01:06 的夜里（工单 #593 的调查，#594 修）。Mac 合盖，DarkWake 期间 Lead 的系统单元和 shadow
// 的模型请求拿到 HTTP 200 以后一个字都不回：
//   · extension 只记 stage_slow，不中止；这一步一直挂着，只能等就地预算的红线停下，再交接、挂起，挂起的单元越积越多；
//   · 一个字都没出的一轮走成功的分支，回合记录和健康状态显示一切正常；
//   · clock gap 的门槛是 30 秒，27 秒的维护睡眠漏掉了；红线以后 prompt.returned 比 clock.gap 先到，交接提示写了「17 分 56 秒」。
// 时间线按比例照搬，人和原文是编造的。
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ClockGapDetector, clockGapThreshold, emptyRedLineTurnError, emptyRedLineUnit, isModelNoResponse, modelNoResponseError, initialSchedulerState, leadSchedulerExtension, LeadSchedulerRuntime,
  modelStall, redLineMessage, redLinePhase, runShadowTurn, schedulerStep, StallWatch,
  type BudgetFacts, type SchedulerEffect, type SchedulerEvent, type SchedulerLimits, type SchedulerState, type ShadowSession,
} from "../src/index.js";
import { classifyLeadModelError, isLeadTransportFailure } from "@pi-lead-child/protocol";

const LIMITS: SchedulerLimits = {
  yellowToolCalls: 10, yellowMs: 120_000, budgetMs: 150_000, handoffMs: 30_000,
  queueNoticeMs: 300_000, userQueueNoticeMs: 60_000,
};
const facts = (): BudgetFacts => ({ limits: LIMITS, compacting: false, canAbort: true, waiting: () => [] });
const POLL_MS = 3_000;

type Handler = (event: any) => unknown;
function fakePi() {
  const handlers = new Map<string, Handler[]>();
  const entries: Array<{ type: string; data: any }> = [];
  const api = {
    on: (name: string, handler: Handler) => { handlers.set(name, [...(handlers.get(name) ?? []), handler]); return () => {}; },
    appendEntry: (type: string, data: unknown) => { entries.push({ type, data }); },
    sendMessage: () => {},
  };
  const emit = (name: string, event: Record<string, unknown> = {}) => {
    for (const handler of handlers.get(name) ?? []) handler({ type: name, ...event });
  };
  return { api, emit, entries };
}

const assistant = (stopReason = "stop") => ({ message: { role: "assistant", stopReason } });

// 墙钟、醒着的时间和定时器一起走：awake 是醒着过了这么久；sleep 是 Mac 睡着（定时器照样在醒来那一刻到点，
// 2026-11-24 夜里的日志就是这样：交接窗口的定时器在睡眠里过去）。
let wall = 0;
let paused = 0;
beforeEach(() => {
  vi.useFakeTimers();
  wall = 5_000_000;
  paused = 0;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});
const awake = (ms: number) => { for (let left = ms; left > 0; left -= 1_000) { const step = Math.min(1_000, left); wall += step; vi.advanceTimersByTime(step); } };
const sleep = (ms: number) => { wall += ms; paused += ms; vi.advanceTimersByTime(ms); };

describe("a model request that gets 200 and then no output (criterion 1)", () => {
  function lead(options: { awakeNow?: () => number } = {}) {
    const lines: string[] = [];
    const stalls: unknown[] = [];
    const pi = fakePi();
    const scheduler = {
      unit: { id: "unit_night" }, noteStage: () => {}, bindSessionRecorder: () => {}, unbindSessionRecorder: () => {}, noteStageSlow: () => {},
      ...(options.awakeNow ? { awakeNow: options.awakeNow } : {}),
      stageTimeout: (stall: unknown) => { stalls.push(stall); return []; },
    };
    leadSchedulerExtension({ log: (line) => lines.push(line), turnId: () => null, now: () => wall, scheduler: scheduler as never })(pi.api as never);
    pi.emit("agent_start");
    pi.emit("turn_start", { turnIndex: 0, timestamp: wall });
    pi.emit("before_provider_request", { payload: {} });
    pi.emit("after_provider_response", { status: 200, headers: {} });
    return { ...pi, lines, stalls };
  }

  it("stops waiting for the first output after the threshold of awake time (old behavior: only a stage_slow line)", () => {
    const { lines, stalls, entries } = lead();
    awake(119_000);
    expect(stalls).toEqual([]);
    awake(2_000);
    expect(stalls).toEqual([expect.objectContaining({ stage: "B2", thresholdMs: 120_000 })]);
    expect((stalls[0] as { waitedMs: number }).waitedMs).toBeGreaterThanOrEqual(120_000);
    expect(lines.find((line) => line.startsWith("[sched] stage.timeout "))).toMatch(/^\[sched\] stage\.timeout stage=B2 unit=unit_night .*thresholdMs=120000$/u);
    expect(entries.some((entry) => entry.data.kind === "stage_timeout")).toBe(true);
    // 只报一次。
    awake(300_000);
    expect(stalls).toHaveLength(1);
  });

  it("does not count the time the Mac slept", () => {
    const { stalls } = lead({ awakeNow: () => wall - paused });
    awake(30_000);
    sleep(17 * 60_000);
    awake(30_000);
    sleep(27_000);
    awake(30_000);
    expect(stalls).toEqual([]);
    // 每 5 秒看一次：醒着满 120 秒以后最多再过 5 秒报。
    awake(36_000);
    expect(stalls).toEqual([expect.objectContaining({ stage: "B2" })]);
  });

  it("stops a stream that goes silent after it started", () => {
    const { emit, stalls } = lead();
    awake(4_000);
    emit("message_update", assistant());
    awake(59_000);
    expect(stalls).toEqual([]);
    awake(2_000);
    expect(stalls).toEqual([expect.objectContaining({ stage: "C", thresholdMs: 60_000 })]);
  });

  it("takes the thresholds from the environment", () => {
    vi.stubEnv("PLC_LEAD_FIRST_OUTPUT_TIMEOUT_MS", "5000");
    const { stalls } = lead();
    awake(6_000);
    expect(stalls).toEqual([expect.objectContaining({ stage: "B2", thresholdMs: 5_000 })]);
  });

  it("does not watch while tools run, and not after the answer ended", () => {
    const { emit, stalls } = lead();
    awake(3_000);
    emit("message_update", assistant());
    emit("message_end", assistant("toolUse"));
    emit("tool_execution_start", { toolCallId: "c1", toolName: "bash", args: {} });
    awake(400_000);
    emit("tool_execution_end", { toolCallId: "c1", toolName: "bash", result: {}, isError: false });
    emit("turn_end", { turnIndex: 0 });
    expect(stalls).toEqual([]);
  });
});

describe("the stall stops the unit through the scheduler: no red line, no suspended unit (criteria 1, 2)", () => {
  function runtime() {
    const logs: string[] = [];
    const effects: SchedulerEffect[] = [];
    const stops: number[] = [];
    const sched = new LeadSchedulerRuntime({
      now: () => wall, log: (line) => logs.push(line), execute: (effect) => effects.push(effect),
      stopExecution: () => { stops.push(wall); }, clockGap: { expectedMs: POLL_MS },
    });
    const pi = fakePi();
    leadSchedulerExtension({ log: (line) => logs.push(line), turnId: () => null, now: () => wall, scheduler: sched })(pi.api as never);
    sched.openUnit({ source: "system", lane: 2, origin: "system:blocker", turnId: null });
    sched.dispatch({ type: "unit.begin" });
    // daemon 的轮询：每 3 秒看一次预算。
    const poll = setInterval(() => { sched.dispatch({ type: "budget.check", facts: facts() }); }, POLL_MS);
    return { sched, logs, effects, stops, pi, stopPolling: () => clearInterval(poll) };
  }

  it("aborts with stage_timeout, then neither the red line nor the hand-off happens", () => {
    const { sched, logs, effects, stops, pi, stopPolling } = runtime();
    pi.emit("agent_start");
    pi.emit("turn_start", { turnIndex: 0, timestamp: wall });
    pi.emit("before_provider_request", { payload: {} });
    pi.emit("after_provider_response", { status: 200, headers: {} });
    awake(121_000);
    expect(stops).toHaveLength(1);
    expect(sched.controller?.abortReason).toMatchObject({ kind: "stage_timeout", stage: "B2" });
    expect(modelStall(sched.state)).toMatchObject({ kind: "stage_timeout", stage: "B2" });
    expect(logs.some((line) => /^\[sched\] decide .*decision=stage_timeout/u.test(line))).toBe(true);
    // 以前：这一步挂到 150 秒，红线停下（budget），再交接、挂起。
    awake(120_000);
    pi.emit("message_end", assistant("aborted"));
    pi.emit("turn_end", { turnIndex: 0 });
    pi.emit("agent_end");
    const returned = sched.dispatch({ type: "prompt.returned", limits: LIMITS });
    stopPolling();
    expect(returned.filter((effect) => effect.type === "redline.handoff")).toEqual([]);
    expect(redLinePhase(sched.state)).toBeNull();
    expect(sched.unit?.aborts.map((reason) => reason.kind)).toEqual(["stage_timeout"]);
    expect(effects.filter((effect) => effect.type === "unit.suspend" || effect.type === "redline.handoff")).toEqual([]);
    expect(stops).toHaveLength(1);
  });

  it("leaves a unit alone that already has the red line or another abort", () => {
    let state: SchedulerState = initialSchedulerState();
    const send = (event: SchedulerEvent, now: number) => { const step = schedulerStep(state, event, now); state = step.state; return step.effects; };
    send({ type: "unit.open", id: "u", lane: 2, source: "system", origin: "system:blocker", turnId: null }, 0);
    send({ type: "unit.begin" }, 0);
    send({ type: "budget.check", facts: facts() }, 150_000);
    expect(send({ type: "stage.timeout", stage: "B2", waitedMs: 150_000, thresholdMs: 120_000 }, 150_000)
      .filter((effect) => effect.type === "abort")).toEqual([]);
    expect(state.unit?.aborts.map((reason) => reason.kind)).toEqual(["budget"]);
  });
});

describe("a unit that never output a word is not suspended (criterion 2)", () => {
  it("ends the hand-off window of an empty unit without suspending it, and still suspends a unit that wrote something", () => {
    for (const wrote of [false, true]) {
      let state: SchedulerState = initialSchedulerState();
      const effects: SchedulerEffect[] = [];
      const send = (event: SchedulerEvent, now: number) => { const step = schedulerStep(state, event, now); state = step.state; effects.push(...step.effects); };
      send({ type: "unit.open", id: "u", lane: 2, source: "system", origin: "system:blocker", turnId: null }, 0);
      send({ type: "unit.begin" }, 0);
      if (wrote) send({ type: "step.output" }, 1_000);
      send({ type: "budget.check", facts: facts() }, 150_000);
      send({ type: "prompt.returned", limits: LIMITS }, 150_000);
      send({ type: "handoff.timeout" }, 180_000);
      send({ type: "handoff.done" }, 180_000);
      expect(emptyRedLineUnit(state.unit)).toBe(!wrote);
      expect(effects.filter((effect) => effect.type === "unit.suspend")).toEqual(wrote ? [{ type: "unit.suspend", reason: "handoff_timeout" }] : []);
    }
  });
});

describe("the timers leave out short, repeated sleeps (criterion 4)", () => {
  it("sees a 27-second maintenance sleep (old threshold of 30 s missed it)", () => {
    const clock = new ClockGapDetector({ expectedMs: POLL_MS, thresholdMs: clockGapThreshold({}, POLL_MS) });
    expect(clock.observe(0)).toBe(0);
    expect(clock.observe(3_000)).toBe(0);
    // 醒了 1 秒，睡 27 秒，醒来时轮询马上到点。
    expect(clock.observe(3_000 + 28_000)).toBe(25_000);
  });

  it("does not stop a unit for the in-place budget when the Mac sleeps 20 s again and again (old behavior: red line at 150 s of wall time)", () => {
    // daemon 的轮询（以前的样子）：每一拍先报时钟，再看预算。门槛按 daemon 读环境变量的方式取。
    let state: SchedulerState = initialSchedulerState();
    let now = 1_000_000;
    const effects: SchedulerEffect[] = [];
    const send = (event: SchedulerEvent) => { const step = schedulerStep(state, event, now); state = step.state; effects.push(...step.effects); };
    const clock = new ClockGapDetector({ expectedMs: POLL_MS, thresholdMs: clockGapThreshold({}, POLL_MS) });
    clock.observe(now);
    const tick = () => {
      const gapMs = clock.observe(now);
      if (gapMs > 0) send({ type: "clock.gap", gapMs });
      send({ type: "budget.check", facts: facts() });
    };
    send({ type: "unit.open", id: "u", lane: 2, source: "system", origin: "system:blocker", turnId: null });
    send({ type: "unit.begin" });
    // DarkWake：醒 9 秒（3 拍），睡 20 秒。10 轮是 290 秒墙钟，醒着的只有 90 秒。
    for (let round = 0; round < 10; round += 1) {
      for (let beat = 0; beat < 3; beat += 1) { now += POLL_MS; tick(); }
      now += 20_000;
    }
    now += POLL_MS;
    tick();
    expect(effects.filter((effect) => effect.type === "abort")).toEqual([]);
    expect(state.unit?.pausedMs).toBeGreaterThanOrEqual(10 * 17_000);
  });

  it("takes the sleep out before prompt.returned: the hand-off note does not say 17 min 56 s", () => {
    const logs: string[] = [];
    const sched = new LeadSchedulerRuntime({ now: () => wall, log: (line) => logs.push(line), clockGap: { expectedMs: POLL_MS } });
    sched.openUnit({ source: "system", lane: 2, origin: "system:blocker", turnId: null });
    sched.dispatch({ type: "unit.begin" });
    for (let beat = 0; beat < 50; beat += 1) { wall += POLL_MS; sched.dispatch({ type: "budget.check", facts: facts() }); }
    expect(sched.unit?.aborts.map((reason) => reason.kind)).toEqual(["budget"]);
    // 红线中止以后、这一次 prompt 返回以前，Mac 睡了 15 分 26 秒；醒来时 prompt.returned 比轮询先到。
    wall += 926_000;
    const handoff = sched.dispatch({ type: "prompt.returned", limits: LIMITS })
      .find((effect) => effect.type === "redline.handoff") as Extract<SchedulerEffect, { type: "redline.handoff" }>;
    expect(handoff.elapsedMs).toBeLessThan(160_000);
    expect(redLineMessage(handoff.elapsedMs, [], LIMITS.handoffMs)).not.toMatch(/1[0-9] ?分/u);
    expect(logs.some((line) => line.startsWith("[sched] clock.gap_seen "))).toBe(true);
  });

  it("moves the hand-off window past a 25-second sleep (old threshold missed it and suspended the unit)", () => {
    const sched = new LeadSchedulerRuntime({ now: () => wall, log: () => {}, clockGap: { expectedMs: POLL_MS } });
    sched.openUnit({ source: "system", lane: 2, origin: "system:blocker", turnId: null });
    sched.dispatch({ type: "unit.begin" });
    for (let beat = 0; beat < 50; beat += 1) { wall += POLL_MS; sched.dispatch({ type: "budget.check", facts: facts() }); }
    sched.dispatch({ type: "prompt.returned", limits: LIMITS });
    wall += 10_000;
    sched.dispatch({ type: "budget.check", facts: facts() });
    // 交接窗口里睡了 25 秒：窗口的定时器在醒来那一刻到点。醒着的才 10 秒，窗口还剩 20 秒。
    wall += 25_000;
    const fired = sched.dispatch({ type: "handoff.timeout" });
    expect(fired.filter((effect) => effect.type === "unit.suspend")).toEqual([]);
    expect(fired.find((effect) => effect.type === "handoff.rearm")).toBeDefined();
    expect(redLinePhase(sched.state)).toBe("handoff");
  });
});

describe("shadow uses the same rules (criteria 1, 4)", () => {
  // 一个只会挂着的 shadow 会话：prompt 一直不返回，abort 时以中止结束。turn_start 表示请求就要发出。
  function silentSession(options: { requestStarts?: boolean } = {}) {
    const listeners: Array<(event: any) => void> = [];
    let finish: (() => void) | null = null;
    const aborts: number[] = [];
    const session: ShadowSession = {
      subscribe: (listener) => { listeners.push(listener); return () => {}; },
      prompt: () => new Promise<void>((resolve) => {
        finish = () => {
          for (const listener of listeners) listener({ type: "message_end", message: { role: "assistant", stopReason: "aborted", usage: {} } });
          resolve();
        };
        if (options.requestStarts !== false) for (const listener of listeners) listener({ type: "turn_start" });
      }),
      abort: async () => { aborts.push(wall); finish?.(); },
      dispose: () => {},
    };
    return { session, aborts };
  }

  it("stops a shadow request that gets no output, and says the model did not respond (old behavior: waited for the 180 s limit)", async () => {
    vi.stubEnv("PLC_LEAD_FIRST_OUTPUT_TIMEOUT_MS", "2000");
    const { session, aborts } = silentSession();
    const running = runShadowTurn({ session, text: "batch", finished: () => false, timeoutMs: 60_000, now: () => wall });
    awake(3_000);
    expect(aborts).toHaveLength(1);
    const result = await running;
    expect(result.error).toBe("The model did not respond: no output 2 s after the request (model_no_response, stage_timeout:B1, model response timed out)");
  });

  it("does not count the time the Mac slept toward the 180 s limit", async () => {
    const { session, aborts } = silentSession({ requestStarts: false });
    let done = false;
    const running = runShadowTurn({
      session, text: "batch", finished: () => false, now: () => wall, awakeNow: () => wall - paused, stall: false,
    }).then((result) => { done = true; return result; });
    awake(60_000);
    sleep(8 * 60_000);
    awake(60_000);
    sleep(27_000);
    await Promise.resolve();
    expect(aborts).toEqual([]);
    expect(done).toBe(false);
    // 每 5 秒看一次：醒着满 180 秒以后最多再过 5 秒中止。
    awake(66_000);
    const result = await running;
    expect(aborts).toHaveLength(1);
    expect(result.error).toContain("180 秒");
  });
});

describe("the failure text of a model that did not respond", () => {
  it("is written in the user's language and keeps a code the daemon recognizes", () => {
    const zh = modelNoResponseError({ stage: "C", waitedMs: 61_000, thresholdMs: 60_000 }, "zh");
    expect(zh).toBe("模型无响应：输出停了 61 秒 (model_no_response, stage_timeout:C, model response timed out)");
    expect(emptyRedLineTurnError("zh")).toContain("模型无响应");
    expect(emptyRedLineTurnError()).toContain("did not respond");
    for (const text of [zh, emptyRedLineTurnError(), modelNoResponseError({ stage: "B2", waitedMs: 1, thresholdMs: 1 })]) expect(isModelNoResponse(text)).toBe(true);
    expect(isModelNoResponse("503 Service Unavailable")).toBe(false);
  });

  it("makes the daemon probe the network for a stall, but not for a turn the red line cut", () => {
    // 首字超时：先探网络；断网按断网，网是通的就是模型服务的问题（markUpstreamFailure 以后是 unavailable）。
    expect(isLeadTransportFailure(modelNoResponseError({ stage: "B2", waitedMs: 120_000, thresholdMs: 120_000 }))).toBe(true);
    // 红线停下的空单元：按普通的模型失败数（模型熔断），不像断网，也不像账号问题。
    expect(isLeadTransportFailure(emptyRedLineTurnError())).toBe(false);
    expect(classifyLeadModelError(emptyRedLineTurnError())).toBe("unknown");
    expect(classifyLeadModelError(emptyRedLineTurnError("zh"))).toBe("unknown");
  });
});

describe("the stall watch", () => {
  it("reports B1 before the response headers, and nothing after end()", () => {
    let now = 0;
    const stalls: unknown[] = [];
    const watch = new StallWatch({ limits: { firstOutputMs: 100, streamIdleMs: 100 }, awakeNow: () => now, onStall: (stall) => stalls.push(stall) });
    watch.request();
    now = 150;
    expect(watch.check()).toMatchObject({ stage: "B1", waitedMs: 150 });
    expect(watch.check()).toBeNull();
    watch.request();
    watch.end();
    now = 1_000;
    expect(watch.check()).toBeNull();
    expect(stalls).toHaveLength(1);
    watch.dispose();
  });
});
