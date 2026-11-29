// 维护唤醒（DarkWake）的判断和推迟的留档（工单 #597，power-state.ts）。
import { describe, expect, it } from "vitest";
import {
  createWakeStateProbe, MaintenanceWakeGate, parseSystemState, runsDuringMaintenanceWake, type DeferralRecord, type ProbedWakeState,
  type WakeState,
} from "../src/power-state.js";

const FULL = "Current System Capabilities are: CPU Graphics Audio Network \nCurrent Power State: 4\n";
const DARK = "Current System Capabilities are: CPU Network Disk\nCurrent Power State: 4\n";

describe("reading pmset -g systemstate", () => {
  it("tells a full wake from a maintenance wake by the Graphics capability", () => {
    expect(parseSystemState(FULL)).toBe("full");
    expect(parseSystemState(DARK)).toBe("maintenance");
  });

  it("says unknown when the output has no capability line or no CPU", () => {
    expect(parseSystemState("")).toBe("unknown");
    expect(parseSystemState("pmset: unknown option")).toBe("unknown");
    expect(parseSystemState("Current System Capabilities are: \n")).toBe("unknown");
  });
});

describe("the wake-state probe", () => {
  const settled = () => new Promise((resolve) => setImmediate(resolve));

  it("is unknown off macOS and when the switch is off, and never runs pmset then", () => {
    let runs = 0;
    const run = async () => { runs += 1; return DARK; };
    expect(createWakeStateProbe({ platform: "linux", run })()).toBe("unknown");
    expect(createWakeStateProbe({ platform: "win32", run })()).toBe("unknown");
    expect(createWakeStateProbe({ platform: "darwin", env: { PLC_DARKWAKE_DEFER: "off" }, run })()).toBe("unknown");
    expect(runs).toBe(0);
  });

  it("asks pmset in the background: checking first, then the answer, and it tells the caller when it settles", async () => {
    const answers: WakeState[] = [];
    let release: (text: string) => void = () => {};
    let runs = 0;
    const probe = createWakeStateProbe({
      platform: "darwin", env: {}, onSettled: (state) => { answers.push(state); },
      run: () => { runs += 1; return new Promise<string>((resolve) => { release = resolve; }); },
    });
    expect(probe()).toBe("checking");
    // 还没答复：不再开第二个 pmset。
    expect(probe()).toBe("checking");
    expect(runs).toBe(1);
    release(DARK);
    await settled();
    expect(answers).toEqual(["maintenance"]);
    expect(probe()).toBe("maintenance");
    expect(runs).toBe(1);
  });

  it("is unknown when pmset fails, times out, or throws before it starts", async () => {
    const failing = createWakeStateProbe({ platform: "darwin", env: {}, run: async () => { throw new Error("Command failed: spawn ETIMEDOUT"); } });
    expect(failing()).toBe("checking");
    await settled();
    expect(failing()).toBe("unknown");

    const throwing = createWakeStateProbe({ platform: "darwin", env: {}, run: () => { throw new Error("spawn EAGAIN"); } });
    expect(throwing()).toBe("checking");
    await settled();
    expect(throwing()).toBe("unknown");
  });

  it("caches the answer for a few seconds of wall clock, so a sleep always asks again", async () => {
    let now = 1_000;
    let output = FULL;
    let runs = 0;
    const probe = createWakeStateProbe({ platform: "darwin", env: {}, now: () => now, ttlMs: 5_000, run: async () => { runs += 1; return output; } });
    expect(probe()).toBe("checking");
    await settled();
    expect(probe()).toBe("full");
    output = DARK;
    now += 3_000;
    expect(probe()).toBe("full");
    expect(runs).toBe(1);
    // 机器睡了 27 秒：墙钟跳过去了，缓存过期，重新问。
    now += 27_000;
    expect(probe()).toBe("checking");
    await settled();
    expect(probe()).toBe("maintenance");
    expect(runs).toBe(2);
    // 时钟往回拨：也重新问。
    now -= 60_000;
    output = FULL;
    expect(probe()).toBe("checking");
    await settled();
    expect(probe()).toBe("full");
    expect(runs).toBe(3);
  });
});

describe("what still runs during a maintenance wake", () => {
  it("lets interrupts, blockers, due timers and results someone waits for through", () => {
    expect(runsDuringMaintenanceWake({ level: "interrupt", kind: "timer.fired" }, 9)).toBe(true);
    expect(runsDuringMaintenanceWake({ level: "tell", kind: "inbox.blocker" }, 9)).toBe(true);
    expect(runsDuringMaintenanceWake({ level: "tell", kind: "timer.fired" }, 9)).toBe(true);
    expect(runsDuringMaintenanceWake({ level: "tell", kind: "lead.handed_back" }, 0)).toBe(true);
    expect(runsDuringMaintenanceWake({ level: "tell", kind: "lead.handed_back" }, 1)).toBe(true);
  });

  it("holds ordinary attention and other plain system events", () => {
    expect(runsDuringMaintenanceWake({ level: "tell", kind: "inbox.attention" }, 9)).toBe(false);
    expect(runsDuringMaintenanceWake({ level: "tell", kind: "lead.handed_back" }, 2)).toBe(false);
    expect(runsDuringMaintenanceWake({ level: null, kind: "run.failed" }, 9)).toBe(false);
  });
});

describe("the maintenance-wake gate", () => {
  function gate(states: ProbedWakeState[]) {
    const records: DeferralRecord[] = [];
    const logs: string[] = [];
    let now = 10_000;
    let index = 0;
    const g = new MaintenanceWakeGate({
      state: () => states[Math.min(index++, states.length - 1)]!,
      record: (payload) => { records.push(payload); },
      log: (line) => { logs.push(line); },
      now: () => (now += 1_000),
    });
    return { g, records, logs };
  }

  it("never holds when the machine is awake or the state is unknown", () => {
    const { g, records } = gate(["full", "unknown", "full"]);
    expect(g.holds("digest", 2)).toBe(false);
    expect(g.holds("suspended", 1)).toBe(false);
    expect(g.holds("events", 3)).toBe(false);
    expect(records).toEqual([]);
    expect(g.deferring).toBe(false);
  });

  it("holds during a maintenance wake, records each kind of unit once per stretch, and ends when the machine wakes", () => {
    const { g, records, logs } = gate(["maintenance", "maintenance", "maintenance", "maintenance", "full", "maintenance"]);
    expect(g.holds("digest", 2)).toBe(true);
    expect(g.holds("digest", 2)).toBe(true);
    expect(g.holds("events", 1)).toBe(true);
    expect(g.holds("suspended", 1)).toBe(true);
    expect(records.map((record) => record.unit)).toEqual(["digest", "events", "suspended"]);
    expect(new Set(records.map((record) => record.unitId)).size).toBe(1);
    expect(records[0]).toMatchObject({ unitId: expect.stringMatching(/^darkwake_/u), reason: "maintenance_wake", pending: 2 });
    expect(g.deferring).toBe(true);

    // 真正醒来：照常开，日志写明这一段推迟了什么。
    expect(g.holds("digest", 2)).toBe(false);
    expect(g.deferring).toBe(false);
    expect(logs.some((line) => line.startsWith("[sched] darkwake.end") && line.includes("deferred=digest:2,events:1,suspended:1"))).toBe(true);

    // 下一段维护唤醒：新的一段，再记一条。
    expect(g.holds("digest", 1)).toBe(true);
    expect(records).toHaveLength(4);
    expect(records[3]!.unitId).not.toBe(records[0]!.unitId);
  });

  it("holds while pmset has not answered yet, without counting it as a deferral", () => {
    const { g, records, logs } = gate(["checking", "full"]);
    expect(g.holds("digest", 1)).toBe(true);
    expect(records).toEqual([]);
    expect(g.deferring).toBe(false);
    expect(logs).toEqual([]);
    expect(g.holds("digest", 1)).toBe(false);
  });

  it("still holds when the record cannot be written", () => {
    const logs: string[] = [];
    const g = new MaintenanceWakeGate({
      state: () => "maintenance", record: () => { throw new Error("database is locked"); }, log: (line) => { logs.push(line); },
    });
    expect(g.holds("digest", 1)).toBe(true);
    expect(logs.some((line) => line.includes("could not record the deferral: database is locked"))).toBe(true);
  });
});
