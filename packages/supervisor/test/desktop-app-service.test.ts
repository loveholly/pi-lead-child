// 工单 #541：桌面版的后台服务由 App 用 SMAppService 注册，launchd 拉起的是 App 自己的程序，daemon 和它拉起的命令
// 都算在 Bytezard Lead.app 名下。以前 plist 写在 ~/Library/LaunchAgents，程序是 runtime/versions/<版本>/bin/lead-agent：
// macOS 按路径给每个版本记一条「lead-agent」，本地网络静默被拒。
// 这里走 runDesktopInstall 的完整流程：文件、目录、库和 plist 是真的（临时 home 下面），launchctl、SMAppService、
// 排空和健康检查换成假的。核对：全新安装、从旧 plist 升级、注册失败回滚、要用户批准、App 注册下换版本和它的回滚。
import { existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDb } from "@pi-lead-child/store";
import {
  isAppServiceFingerprint, LEGACY_PLIST_BACKUP, runDesktopInstall, type AppServiceStatus, type DesktopAppService,
} from "../src/deploy/desktop-install.js";
import { APP_SERVICE_LABEL, desktopPlistOptions, LAUNCHD_LABEL, plistContent } from "../src/deploy/launchd.js";
import { addRuntimeVersion, fakeHost, installedRuntime, installState, type Runtime } from "./desktop-fixtures.js";

/** 假的 SMAppService。注册好、批准了时 supervisor 就在跑（和 fakeHost 的 launchd 共用一份状态）。 */
function fakeAppService(env: ReturnType<typeof fakeHost>, o: {
  registerFails?: string; neverStarts?: boolean; needsApproval?: boolean; approves?: boolean; initial?: AppServiceStatus;
  /** Like launchd: while a job with the same label is still loaded, the registration does not take. */
  failsWhileLoaded?: boolean;
} = {}) {
  let status: AppServiceStatus = o.initial ?? "not_registered";
  const service: DesktopAppService & { calls: string[] } = {
    calls: [],
    status: async () => status,
    register: async () => {
      service.calls.push("register");
      env.host.calls.push("app register");
      if (o.registerFails) throw new Error(o.registerFails);
      if (o.failsWhileLoaded && env.host.loaded) return status;
      status = o.needsApproval ? "requires_approval" : "enabled";
      if (status === "enabled" && !o.neverStarts) env.host.loaded = true;
      return status;
    },
    unregister: async () => {
      service.calls.push("unregister");
      env.host.calls.push("app unregister");
      status = "not_registered";
      env.host.loaded = false;
      return status;
    },
  };
  // 用户在「登录项」里点了允许：等的时候服务起来。
  if (o.needsApproval && o.approves) {
    const wait = env.deps.supervisor.waitUntilAvailable;
    env.deps.supervisor.waitUntilAvailable = async (ms) => {
      if (status === "requires_approval") {
        status = "enabled";
        env.host.loaded = true;
      }
      return wait(ms);
    };
  }
  return service;
}

function machine(o: { legacy?: boolean } = {}) {
  const runtime = installedRuntime();
  const env = fakeHost(runtime, { runningCommands: () => [] });
  const legacyXml = plistContent(desktopPlistOptions(runtime.root, join(runtime.dataDir, "logs")));
  if (o.legacy) {
    mkdirSync(env.agentsDir, { recursive: true });
    writeFileSync(env.plistPath, legacyXml);
    env.host.loaded = true;
    writeFileSync(join(runtime.installRoot, "install-state.json"), JSON.stringify({ version: 1, outcome: "installed", installedVersion: "1.3.0" }));
  }
  const cleanups: string[] = [];
  env.deps.cleanupLegacyIdentity = async () => { cleanups.push("cleanup"); };
  env.deps.sleep = async () => {};
  // 旧的 stopRunning 会删掉 plist（ops 的 uninstallAgent），假的也这样做，核对备份在停服务以前就做好了。
  env.deps.launchd.stopRunning = async () => {
    env.host.calls.push("stop");
    env.host.loaded = false;
    rmSync(env.plistPath, { force: true });
  };
  return { ...env, runtime, legacyXml, cleanups };
}

const launchdDone = (events: Array<{ step: string; state: string; code?: string; message: string }>) =>
  events.filter((event) => event.step === "launchd" && event.state === "done").at(-1);

describe("the background service registered by the App (SMAppService)", () => {
  it("registers the service on a fresh Mac and writes no plist into ~/Library/LaunchAgents", async () => {
    const f = machine();
    const app = fakeAppService(f);
    f.deps.appService = app;
    expect(await runDesktopInstall(f.deps)).toMatchObject({ ok: true, outcome: "installed" });
    expect(existsSync(f.plistPath)).toBe(false);
    expect(f.host.calls).toEqual(["capture", "stop", "app register", "ensure_running"]);
    expect(launchdDone(f.host.events)).toMatchObject({ message: "The background service now runs as part of the Bytezard Lead app." });
    expect(launchdDone(f.host.events)?.code).toBeUndefined();

    // 再装一次：已经注册、服务在跑，什么都不动。
    f.host.calls.length = 0;
    expect(await runDesktopInstall(f.deps)).toMatchObject({ ok: true });
    expect(f.host.calls).toEqual(["capture", "ensure_running"]);
    expect(launchdDone(f.host.events)).toMatchObject({ code: "launchd_unchanged" });
  });

  it("moves an existing plist install to the App, keeps the data, removes the old plist and clears the old identity", async () => {
    const f = machine({ legacy: true });
    openDb(join(f.runtime.dataDir, "plc.db")).close();
    writeFileSync(join(f.runtime.dataDir, "config.json"), "{\"env\":{\"EXAMPLE_FLAG\":\"on\"}}\n");
    const app = fakeAppService(f);
    f.deps.appService = app;
    expect(await runDesktopInstall(f.deps)).toMatchObject({ ok: true, outcome: "installed" });
    expect(f.host.calls).toEqual(["capture", "stop", "app register", "ensure_running"]);
    expect(existsSync(f.plistPath)).toBe(false);
    expect(existsSync(join(f.runtime.installRoot, LEGACY_PLIST_BACKUP))).toBe(false);
    expect(f.cleanups).toEqual(["cleanup"]);
    // 数据和配置原样留着。
    expect(existsSync(join(f.runtime.dataDir, "plc.db"))).toBe(true);
    expect(readFileSync(join(f.runtime.dataDir, "config.json"), "utf8")).toContain("EXAMPLE_FLAG");
    expect(installState(f.runtime.installRoot)).toMatchObject({ outcome: "installed", installedVersion: "1.3.0" });
  });

  it("puts the old plist back and starts the service the earlier way when the registration fails", async () => {
    const f = machine({ legacy: true });
    const app = fakeAppService(f, { registerFails: "Operation not permitted" });
    f.deps.appService = app;
    expect(await runDesktopInstall(f.deps)).toMatchObject({ ok: true, outcome: "installed" });
    // 旧 plist 原样回来，bootstrap 过，服务在跑；备份删掉了。
    expect(readFileSync(f.plistPath, "utf8")).toBe(f.legacyXml);
    expect(f.host.loaded).toBe(true);
    // It tries twice (launchd may still be unloading the old job), then goes back to the plist.
    expect(f.host.calls).toEqual(["capture", "stop", "app register", "app register", "app unregister", "stop", `bootstrap ${f.plistPath}`, "ensure_running"]);
    expect(existsSync(join(f.runtime.installRoot, LEGACY_PLIST_BACKUP))).toBe(false);
    expect(f.cleanups).toEqual([]);
    expect(launchdDone(f.host.events)).toMatchObject({
      code: "app_service_fallback",
      message: "The background service could not move into the app, so it runs the earlier way: Operation not permitted",
    });
  });

  // v1.16.3 (2026-11-30): the old supervisor exited, and 0.3 s later the App registered the service under the same label
  // while launchd was still unloading the old job. The registration did not take (status not_registered) and the install
  // went back to the plist. Now it waits until launchd has unloaded the job, and tries once more.
  it("waits until launchd has unloaded the old job before it registers, so the same label does not clash", async () => {
    const f = machine({ legacy: true });
    f.deps.appService = fakeAppService(f, { failsWhileLoaded: true });
    // launchctl bootout returns at once; the job stays loaded for a few more polls.
    let unloadPolls = 3;
    f.deps.launchd.stopRunning = async () => {
      f.host.calls.push("stop");
      rmSync(f.plistPath, { force: true });
    };
    f.deps.launchd.loaded = async () => {
      if (f.host.loaded && unloadPolls-- <= 0) f.host.loaded = false;
      return f.host.loaded;
    };
    const slept: number[] = [];
    f.deps.sleep = async (ms) => { slept.push(ms); };
    expect(await runDesktopInstall(f.deps)).toMatchObject({ ok: true });
    expect(launchdDone(f.host.events)).toMatchObject({ message: "The background service now runs as part of the Bytezard Lead app." });
    expect(launchdDone(f.host.events)?.code).toBeUndefined();
    expect(f.host.calls.filter((call) => call.startsWith("app "))).toEqual(["app register"]);
    expect(slept.length).toBeGreaterThanOrEqual(3);
    expect(existsSync(f.plistPath)).toBe(false);
  });

  it("tries once more when the first registration does not take, and keeps the App service when the second one does", async () => {
    const f = machine({ legacy: true });
    let attempts = 0;
    const app = fakeAppService(f);
    const register = app.register;
    app.register = async () => {
      attempts += 1;
      if (attempts === 1) return "not_registered";
      return register();
    };
    f.deps.appService = app;
    expect(await runDesktopInstall(f.deps)).toMatchObject({ ok: true });
    expect(attempts).toBe(2);
    expect(launchdDone(f.host.events)?.code).toBeUndefined();
    expect(existsSync(f.plistPath)).toBe(false);
  });

  // v1.16.3 (2026-11-30, system log in docs/desktop/privacy-permissions.md): backgroundtaskmanagementd knows a background
  // item by its launchd label ("8.<label>"). The App's agent had the label of the old ~/Library/LaunchAgents plist, so
  //   1. status() reported the old plist's item: enabled ("Found status: 1");
  //   2. desktop-install unregistered, which disabled that item;
  //   3. register() found the existing item "type=legacy agent, disposition=[disabled, …]": "Job is not allowed to bootstrap".
  // The fake below follows those rules. With the old label it falls back to the plist; with APP_SERVICE_LABEL it registers.
  function btmAppService(env: ReturnType<typeof fakeHost>, appLabel: string) {
    // The old plist's item, created when the plist was loaded.
    const items = new Map<string, { kind: "legacy" | "app"; enabled: boolean }>([[LAUNCHD_LABEL, { kind: "legacy", enabled: true }]]);
    const service: DesktopAppService = {
      status: async () => (items.get(appLabel)?.enabled ? "enabled" : "not_registered"),
      unregister: async () => {
        env.host.calls.push("app unregister");
        const item = items.get(appLabel);
        if (item) item.enabled = false;
        return "not_registered";
      },
      register: async () => {
        env.host.calls.push("app register");
        const item = items.get(appLabel);
        if (item?.kind === "legacy" && !item.enabled) throw new Error("Job is not allowed to bootstrap");
        items.set(appLabel, { kind: "app", enabled: true });
        env.host.loaded = true;
        return "enabled";
      },
    };
    return service;
  }

  it("falls back when the App's agent shares the old plist's label (the v1.16.3 failure)", async () => {
    const f = machine({ legacy: true });
    f.deps.appService = btmAppService(f, LAUNCHD_LABEL);
    expect(await runDesktopInstall(f.deps)).toMatchObject({ ok: true });
    expect(launchdDone(f.host.events)).toMatchObject({ code: "app_service_fallback" });
    expect(launchdDone(f.host.events)!.message).toContain("Job is not allowed to bootstrap");
  });

  it("registers when the App's agent has its own label, next to the old plist's item", async () => {
    expect(APP_SERVICE_LABEL).not.toBe(LAUNCHD_LABEL);
    const f = machine({ legacy: true });
    f.deps.appService = btmAppService(f, APP_SERVICE_LABEL);
    expect(await runDesktopInstall(f.deps)).toMatchObject({ ok: true });
    expect(launchdDone(f.host.events)).toMatchObject({ message: "The background service now runs as part of the Bytezard Lead app." });
    expect(launchdDone(f.host.events)?.code).toBeUndefined();
    // Nothing to unregister first: the new label has no item yet.
    expect(f.host.calls.filter((call) => call.startsWith("app "))).toEqual(["app register"]);
    expect(existsSync(f.plistPath)).toBe(false);
  });

  it("writes a plist for the current runtime when a fresh registration fails, so the service still starts", async () => {
    const f = machine();
    f.deps.appService = fakeAppService(f, { neverStarts: true });
    expect(await runDesktopInstall(f.deps)).toMatchObject({ ok: true });
    expect(readFileSync(f.plistPath, "utf8")).toBe(f.legacyXml);
    expect(launchdDone(f.host.events)).toMatchObject({ code: "app_service_fallback" });
    expect(launchdDone(f.host.events)!.message).toContain("did not start in 60 seconds");
  });

  it("tells the user where to allow the background item and waits for it", async () => {
    const f = machine({ legacy: true });
    f.deps.appService = fakeAppService(f, { needsApproval: true, approves: true });
    expect(await runDesktopInstall(f.deps)).toMatchObject({ ok: true });
    const asked = f.host.events.find((event) => event.code === "app_service_needs_approval");
    expect(asked?.message).toContain("Login Items & Extensions");
    expect(launchdDone(f.host.events)?.code).toBeUndefined();
    expect(existsSync(f.plistPath)).toBe(false);
  });

  it("goes back to the plist when the user does not allow the background item", async () => {
    const f = machine({ legacy: true });
    f.deps.appService = fakeAppService(f, { needsApproval: true });
    f.deps.appServiceApprovalWaitMs = 10;
    expect(await runDesktopInstall(f.deps)).toMatchObject({ ok: true });
    expect(launchdDone(f.host.events)).toMatchObject({ code: "app_service_fallback" });
    expect(launchdDone(f.host.events)!.message).toContain("not allowed in Login Items");
    expect(readFileSync(f.plistPath, "utf8")).toBe(f.legacyXml);
    expect(f.host.loaded).toBe(true);
  });

  // v1.17.0 (2026-12-10, system log and `launchctl print gui/<uid>/com.bytezard.plc.service`): the App has no Team ID, so
  // the background item's code requirement (LWCR) pins the cdhash of the App's binary. An App update brings a new binary.
  // Unregister and register keep the same background item and its old pin, so launchd kills the new binary at once:
  // "OS_REASON_CODESIGNING | Launch Constraint Violation". launchd spawns again after ThrottleInterval (30 s); that spawn
  // asks for a repair, which removes the item, and fails. Only a registration after that gets a new item and a new pin.
  // The update waited 60 s for the supervisor and rolled back. Reproduced with a test App on macOS 27.2.1: re-registering
  // at once does not help; re-registering after launchd's second spawn does, every time.
  // v1.19.1 (2026-12-14): the repair does not remove the item at once. The install registered again 45 ms after launchd
  // asked for the repair; the item was still there, the new registration kept the old pin and was refused again. In the
  // v1.17.0 log the item went away 50 to 100 ms after the repair started.
  // The fake below follows those rules: the repair removes the item after `repairMs` of waiting (default 100 ms).
  function pinnedAppService(env: ReturnType<typeof fakeHost>, o: { binary: string; pinned: string; running: boolean; repairMs?: number }) {
    let item: { pin: string } | null = { pin: o.pinned };
    let repairLeftMs: number | null = null;
    let job: { runs: number; refused: boolean; waitedMs: number } | null = { runs: 1, refused: !o.running, waitedMs: 0 };
    env.host.loaded = o.running;
    const spawn = () => {
      if (!job) return;
      job.runs += 1;
      job.waitedMs = 0;
      if (item && item.pin === o.binary) {
        job.refused = false;
        env.host.loaded = true;
        return;
      }
      // The second spawn after a refusal is launchd's repair: it fails too, and it removes the item a little later.
      if (job.refused && job.runs >= 2 && repairLeftMs === null) repairLeftMs = o.repairMs ?? 100;
      job.refused = true;
    };
    const service: DesktopAppService & { launchdStartsItAgain(): boolean } = {
      // The Mac restarts (or the service exits): launchd starts the registered job again, with the item's pin as it is now.
      launchdStartsItAgain: () => {
        if (!job) return false;
        env.host.loaded = false;
        job = { runs: 0, refused: false, waitedMs: 0 };
        spawn();
        return env.host.loaded;
      },
      status: async () => (job ? "enabled" : "not_registered"),
      unregister: async () => {
        env.host.calls.push("app unregister");
        job = null;
        env.host.loaded = false;
        return "not_registered";
      },
      register: async () => {
        env.host.calls.push("app register");
        item ??= { pin: o.binary };
        job = { runs: 0, refused: false, waitedMs: 0 };
        spawn();
        return "enabled";
      },
    };
    const launchctl = env.deps.takeover.launchctl;
    env.deps.takeover.launchctl = async (args) => {
      if (args[0] !== "print" || args[1] !== `gui/501/${APP_SERVICE_LABEL}`) return launchctl(args);
      if (!job) return { ok: false, out: `Could not find service "${APP_SERVICE_LABEL}" in domain for user gui: 501` };
      return {
        ok: true,
        out: job.refused
          ? `\tstate = spawn scheduled\n\truns = ${job.runs}\n\tlast exit reason = OS_REASON_CODESIGNING\n\tjob state = spawn failed\n`
          : `\tstate = running\n\truns = ${job.runs}\n\tlast exit code = (never exited)\n\tjob state = running\n`,
      };
    };
    // Time passes only in sleep: launchd spawns a refused job again after ThrottleInterval.
    env.deps.sleep = async (ms) => {
      if (repairLeftMs !== null) {
        repairLeftMs -= ms;
        if (repairLeftMs <= 0) {
          item = null;
          repairLeftMs = null;
        }
      }
      if (!job?.refused) return;
      job.waitedMs += ms;
      if (job.waitedMs >= 30_000) spawn();
    };
    env.deps.takeover.health = async () => {
      env.host.calls.push("health");
      if (!env.host.loaded) throw new Error("新的 supervisor 在 60 秒内没有开始监听");
    };
    return service;
  }

  describe("a new App binary while the background item still pins the old one", () => {
    it("lets launchd drop the stale item and registers again when the update restarts the service", async () => {
      const f = machine();
      f.deps.appService = pinnedAppService(f, { binary: "cdhash-1.3.0", pinned: "cdhash-1.2.0", running: true });
      openDb(join(f.runtime.dataDir, "plc.db")).close();
      addRuntimeVersion(f.runtime.installRoot, "1.2.0");
      writeFileSync(join(f.runtime.installRoot, "install-state.json"), JSON.stringify({ version: 1, outcome: "installed", installedVersion: "1.2.0" }));
      expect(await runDesktopInstall(f.deps)).toMatchObject({ ok: true, outcome: "installed" });
      expect(f.host.calls.filter((call) => call.startsWith("app "))).toEqual(["app unregister", "app register", "app unregister", "app register"]);
      expect(f.host.events.find((event) => event.code === "app_service_stale_signature")).toMatchObject({
        step: "takeover", state: "running", message: expect.stringContaining("about 30 seconds"),
      });
      expect(installState(f.runtime.installRoot)).toMatchObject({ outcome: "installed", installedVersion: "1.3.0" });
    });

    it("registers again when the service did not start after an App update that did not restart it", async () => {
      // A web-only update swaps the App but keeps the old service process. After a restart of the Mac, launchd refuses the new
      // binary; opening the App runs the install again.
      const f = machine();
      f.deps.appService = pinnedAppService(f, { binary: "cdhash-1.3.0", pinned: "cdhash-1.2.0", running: false });
      expect(await runDesktopInstall(f.deps)).toMatchObject({ ok: true, outcome: "installed" });
      expect(launchdDone(f.host.events)).toMatchObject({ message: "The background service now runs as part of the Bytezard Lead app." });
      expect(launchdDone(f.host.events)?.code).toBeUndefined();
      expect(f.host.events.find((event) => event.code === "app_service_stale_signature")).toMatchObject({ step: "launchd" });
      expect(f.host.calls.filter((call) => call.startsWith("app "))).toEqual(["app unregister", "app register", "app unregister", "app register"]);
      expect(existsSync(f.plistPath)).toBe(false);
    });

    it("waits for the repair to remove the old item before it registers again (v1.19.1)", async () => {
      // Registered again 45 ms after the repair started: refused again, rolled back after 60 s.
      const f = machine();
      f.deps.appService = pinnedAppService(f, { binary: "launcher", pinned: "app-1.19.0", running: false });
      expect(await runDesktopInstall(f.deps)).toMatchObject({ ok: true, outcome: "installed" });
      expect(launchdDone(f.host.events)?.code).toBeUndefined();
      expect(f.host.calls.filter((call) => call.startsWith("app "))).toEqual(["app unregister", "app register", "app unregister", "app register"]);
    });

    it("waits for another repair when the first one was slower than the wait", async () => {
      const f = machine();
      f.deps.appService = pinnedAppService(f, { binary: "launcher", pinned: "app-1.19.0", running: false, repairMs: 8_000 });
      expect(await runDesktopInstall(f.deps)).toMatchObject({ ok: true, outcome: "installed" });
      expect(launchdDone(f.host.events)?.code).toBeUndefined();
      expect(f.host.calls.filter((call) => call.startsWith("app "))).toEqual([
        "app unregister", "app register", "app unregister", "app register", "app unregister", "app register",
      ]);
      expect(f.host.events.filter((event) => event.code === "app_service_stale_signature")).toHaveLength(1);
    });

    it("keeps one registration when the new binary starts", async () => {
      const f = machine();
      f.deps.appService = pinnedAppService(f, { binary: "cdhash-1.3.0", pinned: "cdhash-1.3.0", running: false });
      expect(await runDesktopInstall(f.deps)).toMatchObject({ ok: true });
      expect(f.host.calls.filter((call) => call.startsWith("app "))).toEqual(["app unregister", "app register"]);
      expect(f.host.events.find((event) => event.code === "app_service_stale_signature")).toBeUndefined();
    });
  });

  // 2026-12-11: an App update that does not restart the service (update kind none or web, or the same runtime version) left
  // the background item pinned to the earlier BundleProgram. The service kept running in the old process; the next time
  // launchd started it (a restart of the Mac), macOS refused the new program until the App ran the install again.
  // BundleProgram is now a launcher whose bytes do not change between versions. When it (or the plist) does change, the App's
  // fingerprint of the service changes, and the install registers again even though the service runs.
  describe("the fingerprint of the App's background service", () => {
    const OLD = `${"a".repeat(40)}:${"c".repeat(64)}`;
    const NEW = `${"b".repeat(40)}:${"c".repeat(64)}`;
    const recorded = (f: ReturnType<typeof machine>, fingerprint?: string) => writeFileSync(
      join(f.runtime.installRoot, "install-state.json"),
      JSON.stringify({ version: 1, outcome: "installed", installedVersion: "1.3.0", ...(fingerprint ? { appServiceFingerprint: fingerprint } : {}) }),
    );

    it("registers again when the App's launcher changed, so the next start by launchd runs the new App", async () => {
      const f = machine();
      const app = pinnedAppService(f, { binary: "launcher-b", pinned: "launcher-a", running: true });
      f.deps.appService = app;
      f.deps.appServiceFingerprint = NEW;
      recorded(f, OLD);
      expect(await runDesktopInstall(f.deps)).toMatchObject({ ok: true, outcome: "installed" });
      expect(f.host.events.filter((event) => event.step === "launchd" && event.state === "running").map((event) => event.message))
        .toContainEqual(expect.stringContaining("registers the service again"));
      expect(f.host.events.find((event) => event.code === "app_service_stale_signature")).toMatchObject({ step: "launchd" });
      expect(installState(f.runtime.installRoot)).toMatchObject({ appServiceFingerprint: NEW });
      expect(app.launchdStartsItAgain()).toBe(true);
    });

    it("registers again the first time the App gives a fingerprint (an App from before the launcher)", async () => {
      const f = machine();
      const app = pinnedAppService(f, { binary: "launcher-a", pinned: "app-1.17.0", running: true });
      f.deps.appService = app;
      f.deps.appServiceFingerprint = NEW;
      recorded(f);
      expect(await runDesktopInstall(f.deps)).toMatchObject({ ok: true });
      expect(installState(f.runtime.installRoot)).toMatchObject({ appServiceFingerprint: NEW });
      expect(app.launchdStartsItAgain()).toBe(true);
    });

    it("leaves the running service alone when the fingerprint is the one it registered with", async () => {
      const f = machine();
      const app = pinnedAppService(f, { binary: "launcher-a", pinned: "launcher-a", running: true });
      f.deps.appService = app;
      f.deps.appServiceFingerprint = NEW;
      recorded(f, NEW);
      expect(await runDesktopInstall(f.deps)).toMatchObject({ ok: true });
      expect(launchdDone(f.host.events)).toMatchObject({ code: "launchd_unchanged" });
      expect(f.host.calls.filter((call) => call.startsWith("app ") || call === "stop")).toEqual([]);
      expect(app.launchdStartsItAgain()).toBe(true);
    });

    it("compares nothing when the App gives no fingerprint (an earlier App)", async () => {
      const f = machine();
      f.deps.appService = pinnedAppService(f, { binary: "launcher-a", pinned: "launcher-a", running: true });
      recorded(f, OLD);
      expect(await runDesktopInstall(f.deps)).toMatchObject({ ok: true });
      expect(launchdDone(f.host.events)).toMatchObject({ code: "launchd_unchanged" });
      expect(installState(f.runtime.installRoot)).toMatchObject({ appServiceFingerprint: OLD });
    });

    it("records the fingerprint when the update's restart registered the service, and does not register a second time", async () => {
      const f = machine();
      f.deps.appService = fakeAppService(f, { initial: "enabled" });
      f.deps.appServiceFingerprint = NEW;
      f.host.loaded = true;
      openDb(join(f.runtime.dataDir, "plc.db")).close();
      addRuntimeVersion(f.runtime.installRoot, "1.2.0");
      writeFileSync(join(f.runtime.installRoot, "install-state.json"), JSON.stringify({ version: 1, outcome: "installed", installedVersion: "1.2.0" }));
      expect(await runDesktopInstall(f.deps)).toMatchObject({ ok: true, outcome: "installed" });
      expect(f.host.calls.filter((call) => call.startsWith("app "))).toEqual(["app unregister", "app register"]);
      expect(launchdDone(f.host.events)).toMatchObject({ code: "launchd_unchanged" });
      expect(installState(f.runtime.installRoot)).toMatchObject({ appServiceFingerprint: NEW });
    });

    it("forgets the fingerprint when the service goes back to the plist", async () => {
      const f = machine({ legacy: true });
      f.deps.appService = fakeAppService(f, { registerFails: "SMAppService said no" });
      f.deps.appServiceFingerprint = NEW;
      writeFileSync(join(f.runtime.installRoot, "install-state.json"),
        JSON.stringify({ version: 1, outcome: "installed", installedVersion: "1.3.0", appServiceFingerprint: OLD }));
      expect(await runDesktopInstall(f.deps)).toMatchObject({ ok: true });
      expect(launchdDone(f.host.events)).toMatchObject({ code: "app_service_fallback" });
      expect(installState(f.runtime.installRoot).appServiceFingerprint).toBeUndefined();
    });

    it("accepts only a cdhash and a SHA-256 in hex", () => {
      expect(isAppServiceFingerprint(NEW)).toBe(true);
      expect(isAppServiceFingerprint(`${"b".repeat(64)}:${"c".repeat(64)}`)).toBe(true);
      expect(isAppServiceFingerprint(`${"b".repeat(40)}:${"c".repeat(63)}`)).toBe(false);
      expect(isAppServiceFingerprint(`${"B".repeat(40)}:${"c".repeat(64)}`)).toBe(false);
      expect(isAppServiceFingerprint(`--root:${"c".repeat(64)}`)).toBe(false);
    });
  });

  describe("a new runtime version while the App runs the service", () => {
    function upgraded() {
      const f = machine();
      f.deps.appService = fakeAppService(f, { initial: "enabled" });
      f.host.loaded = true;
      openDb(join(f.runtime.dataDir, "plc.db")).close();
      addRuntimeVersion(f.runtime.installRoot, "1.2.0");
      writeFileSync(join(f.runtime.installRoot, "install-state.json"), JSON.stringify({ version: 1, outcome: "installed", installedVersion: "1.2.0" }));
      return f;
    }
    const shellPointsCurrentAt = (runtime: Runtime, version: string) => {
      rmSync(runtime.root);
      symlinkSync(join("versions", version), runtime.root);
    };

    it("restarts by unregistering and registering again, and writes no plist", async () => {
      const f = upgraded();
      expect(await runDesktopInstall(f.deps)).toMatchObject({ ok: true, outcome: "installed" });
      expect(f.host.events.find((event) => event.step === "detect" && event.state === "done")).toMatchObject({ takeover: "upgrade" });
      expect(f.host.calls).toEqual(expect.arrayContaining(["drain", "app unregister", "app register", "health"]));
      expect(f.host.calls.filter((call) => call.startsWith("launchctl bootstrap") || call.startsWith("bootstrap"))).toEqual([]);
      expect(existsSync(f.plistPath)).toBe(false);
      expect(installState(f.runtime.installRoot)).toMatchObject({ installedVersion: "1.3.0", serviceVersion: "1.3.0" });
    });

    it("points current back and registers again when the new version does not start", async () => {
      const f = upgraded();
      f.deps.takeover.health = async () => { throw new Error("the new daemon did not answer status"); };
      expect(await runDesktopInstall(f.deps)).toMatchObject({ ok: false, code: "takeover_rolled_back" });
      expect(readlinkSync(f.runtime.root)).toBe(join("versions", "1.2.0"));
      expect(f.host.loaded).toBe(true);
      expect(f.host.calls.filter((call) => call.startsWith("app "))).toEqual(["app unregister", "app register", "app unregister", "app register"]);
      expect(existsSync(f.plistPath)).toBe(false);
      shellPointsCurrentAt(f.runtime, "1.3.0");
    });
  });
});
