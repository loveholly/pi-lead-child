// Linux 的桌面端连 install-linux.sh 装好的服务（工单 #810）：在跑时直接打开网关；没装时说清楚怎么装；
// 没在跑时先 systemctl --user start，等 supervisor.sock，再 ops start，最后等 daemon 回答。
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import type { InstallProgress } from "../src/install.js";
import { installView } from "../src/install-view.js";
import { connectLinuxService, SYSTEMD_UNIT, type LinuxServiceDeps } from "../src/linux-service.js";
import { runtimeCommand, shellPaths } from "../src/paths.js";
import type { ExecFile } from "../src/process.js";

function setup(o: { installed?: boolean } = {}) {
  const home = tempDir("plc-desktop-linux-");
  const paths = shellPaths({}, home, "linux");
  if (o.installed ?? true) {
    const command = runtimeCommand(paths.current);
    mkdirSync(join(paths.current, "bin"), { recursive: true });
    mkdirSync(join(paths.current, "apps", "daemon", "dist"), { recursive: true });
    writeFileSync(command.node, "#!/bin/sh\n");
    chmodSync(command.node, 0o755);
    writeFileSync(command.ops, "// ops\n");
  }
  return { paths };
}

/** 假的命令和 daemon：answerAfter 次以后 status 才回答；failing 里的命令失败。 */
function fakes(o: { answerAfter?: number; failing?: string[]; supervisorAfter?: number } = {}) {
  const calls: string[] = [];
  let asked = 0;
  let probes = 0;
  const execFile: ExecFile = async (file, args) => {
    const line = [file.split("/").at(-1), ...args.map((arg) => arg.split("/").at(-1))].join(" ");
    calls.push(line);
    if (o.failing?.some((prefix) => line.startsWith(prefix))) {
      throw Object.assign(new Error("Command failed"), { stdout: "", stderr: `${line}: Unit not found.\n` });
    }
    return { stdout: "", stderr: "" };
  };
  const deps: Omit<LinuxServiceDeps, "paths"> = {
    locale: "en",
    execFile,
    daemonStatus: async () => {
      asked += 1;
      return asked > (o.answerAfter ?? 0) ? { gatewayUrl: "http://127.0.0.1:47130" } : null;
    },
    supervisorListening: async () => {
      probes += 1;
      calls.push("probe supervisor.sock");
      return probes > (o.supervisorAfter ?? 0);
    },
    sleep: async () => {},
    startTimeoutMs: 5_000,
  };
  return { calls, deps, asked: () => asked };
}

describe("connectLinuxService", () => {
  it("opens the gateway at once when the daemon answers, without starting anything", async () => {
    const { paths } = setup();
    const { calls, deps } = fakes();
    const seen: InstallProgress[] = [];
    const progress = await connectLinuxService({ ...deps, paths }, (next) => seen.push(next));
    expect(progress).toMatchObject({ stage: "ready", gatewayUrl: "http://127.0.0.1:47130" });
    expect(calls).toEqual([]);
    // The install page shows one row: the service was installed by install-linux.sh.
    const view = installView({ kind: "progress", progress }, { leadName: "Fairy", locale: "en" });
    expect(view.steps.map((step) => step.id)).toEqual(["start"]);
  });

  it("says how to install the service when install-linux.sh has not installed it, and starts nothing", async () => {
    const { paths } = setup({ installed: false });
    const { calls, deps } = fakes({ answerAfter: 99 });
    const progress = await connectLinuxService({ ...deps, paths }, () => {});
    expect(progress.stage).toBe("failed");
    expect(progress.error?.code).toBe("service_not_installed");
    expect(progress.error?.message).toContain("install-linux.sh");
    expect(calls).toEqual([]);
    const view = installView({ kind: "progress", progress }, { leadName: "Fairy", locale: "en" });
    expect(view.actions.map((action) => action.id)).toEqual(["retry", "logs", "diagnostics"]);
  });

  it("starts the systemd user service, waits for the supervisor, asks it to start the daemon, then opens the gateway", async () => {
    const { paths } = setup();
    const { calls, deps } = fakes({ answerAfter: 3, supervisorAfter: 2 });
    const progress = await connectLinuxService({ ...deps, paths }, () => {});
    expect(progress).toMatchObject({ stage: "ready", gatewayUrl: "http://127.0.0.1:47130" });
    expect(calls).toEqual([
      `systemctl --user start ${SYSTEMD_UNIT}`,
      "probe supervisor.sock",
      "probe supervisor.sock",
      "probe supervisor.sock",
      "lead-agent ops.mjs start",
    ]);
  });

  it("starts a background process with ops start when there is no systemd user service (containers)", async () => {
    const { paths } = setup();
    const { calls, deps } = fakes({ answerAfter: 1, failing: ["systemctl"] });
    const progress = await connectLinuxService({ ...deps, paths }, () => {});
    expect(progress.stage).toBe("ready");
    // Without systemd there is no supervisor to wait for: ops start spawns one itself.
    expect(calls).toEqual([`systemctl --user start ${SYSTEMD_UNIT}`, "lead-agent ops.mjs start"]);
  });

  it("shows why the service did not start", async () => {
    const { paths } = setup();
    const { deps } = fakes({ answerAfter: 99, failing: ["systemctl", "lead-agent"] });
    const progress = await connectLinuxService({ ...deps, paths }, () => {});
    expect(progress.stage).toBe("failed");
    expect(progress.error?.code).toBe("service_not_started");
    expect(progress.error?.message).toContain("lead-agent ops.mjs start: Unit not found.");
    expect(progress.error?.message).toContain("Show Logs");
  });

  it("gives up after the start timeout when the daemon never answers", async () => {
    const { paths } = setup();
    const { deps, asked } = fakes({ answerAfter: 999 });
    const progress = await connectLinuxService({ ...deps, paths, startTimeoutMs: 3_000 }, () => {});
    expect(progress.error?.code).toBe("service_not_started");
    // One status before starting, then one per second until the timeout.
    expect(asked()).toBe(5);
  });
});
