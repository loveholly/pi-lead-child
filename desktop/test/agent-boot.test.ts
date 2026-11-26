// 工单 #541：launchd 拉起 App 的程序，它再拉起运行包里的 supervisor（agent-boot.ts）。核对路径、环境、日志、信号和退出码。
import { EventEmitter } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { agentBootPlan, EXIT_RUNTIME_MISSING, exitCodeFor, FORWARDED_SIGNALS, runAgentBoot } from "../src/agent-boot.js";

describe("agentBootPlan", () => {
  it("runs runtime/current's Node and supervisor in the data folder, and does not pass ELECTRON_RUN_AS_NODE on", () => {
    const plan = agentBootPlan({ ELECTRON_RUN_AS_NODE: "1", PATH: "/usr/bin" }, "/Users/alice");
    const dir = "/Users/alice/Library/Application Support/Bytezard Lead";
    expect(plan).toMatchObject({
      dataDir: dir,
      node: `${dir}/runtime/current/bin/lead-agent`,
      entry: `${dir}/runtime/current/apps/daemon/dist/supervisor.mjs`,
      root: `${dir}/runtime/current`,
      outLog: `${dir}/logs/supervisor.out.log`,
      errLog: `${dir}/logs/supervisor.err.log`,
    });
    expect(plan.env).toEqual({ PATH: "/usr/bin" });
    expect(agentBootPlan({ PLC_DATA_DIR: "/tmp/plc" }, "/Users/alice").node).toBe("/tmp/plc/runtime/current/bin/lead-agent");
  });

  it("exits with the supervisor's code, or 1 when a signal killed it", () => {
    expect(exitCodeFor(0, null)).toBe(0);
    expect(exitCodeFor(3, null)).toBe(3);
    expect(exitCodeFor(null, "SIGKILL")).toBe(1);
  });
});

describe("runAgentBoot", () => {
  function runtime() {
    const dataDir = join(tempDir("plc-agent-boot-"), "Bytezard Lead");
    const plan = agentBootPlan({ PLC_DATA_DIR: dataDir }, "/Users/alice");
    mkdirSync(join(plan.root, "bin"), { recursive: true });
    mkdirSync(join(plan.root, "apps", "daemon", "dist"), { recursive: true });
    writeFileSync(plan.node, "");
    writeFileSync(plan.entry, "");
    return plan;
  }

  it("starts the supervisor with its logs, forwards stop signals, and exits the same way", () => {
    const plan = runtime();
    const child = Object.assign(new EventEmitter(), { kill: vi.fn() });
    const spawn = vi.fn(() => child);
    const handlers = new Map<string, () => void>();
    const exit = vi.fn();
    runAgentBoot({ plan, spawn: spawn as never, exit, on: (signal, listener) => handlers.set(signal, listener) });
    expect(spawn).toHaveBeenCalledWith(plan.node, [plan.entry], expect.objectContaining({ cwd: plan.root, env: plan.env }));
    const stdio = (spawn.mock.calls[0] as unknown as [string, string[], { stdio: unknown[] }])[2].stdio;
    expect(stdio[0]).toBe("ignore");
    expect(typeof stdio[1]).toBe("number");
    expect([...handlers.keys()]).toEqual([...FORWARDED_SIGNALS]);
    handlers.get("SIGTERM")!();
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    child.emit("exit", 0, null);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("writes why and exits 78 when the runtime is not installed, so launchd tries again later", () => {
    const dataDir = join(tempDir("plc-agent-boot-"), "Bytezard Lead");
    const plan = agentBootPlan({ PLC_DATA_DIR: dataDir }, "/Users/alice");
    const spawn = vi.fn();
    const exit = vi.fn();
    expect(runAgentBoot({ plan, spawn: spawn as never, exit, on: () => {} })).toBeNull();
    expect(spawn).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(EXIT_RUNTIME_MISSING);
    expect(readFileSync(plan.errLog, "utf8")).toContain("the runtime is not installed");
  });
});
