// 工单 #541：后台服务由 App 用 SMAppService 注册。核对 App 包里的 plist、打包配置，和 App 怎么回答 desktop-install 的请求。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { AGENT_BOOT_EVAL } from "../src/agent-boot.js";
import {
  answerAppServiceRequest, APP_SERVICE_PLIST, electronAppService, normalizeStatus, SERVICE_LAUNCHER, serviceFingerprint, smAppServiceLogReason,
  type AppService,
} from "../src/app-service.js";
import { APP_SERVICE_LABEL, SUPERVISOR_LABEL } from "../src/paths.js";

const DESKTOP = join(import.meta.dirname, "..");
const plistXml = readFileSync(join(DESKTOP, "assets", "LaunchAgents", APP_SERVICE_PLIST), "utf8");
const builder = parse(readFileSync(join(DESKTOP, "desktop-builder.yml"), "utf8")) as {
  productName: string;
  afterSign: string;
  electronFuses?: Record<string, boolean>;
  // 启动器、plist 和启动脚本只进 macOS 的 App（工单 #810：Linux 的包不带）。
  mac: { extendInfo: Record<string, string>; extraResources: Array<{ from: string; to: string }>; extraFiles: Array<{ from: string; to: string }> };
};

const value = (key: string) => new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`).exec(plistXml)?.[1];

describe("the plist inside the App", () => {
  // v1.16.3: the same label as the old ~/Library/LaunchAgents plist made macOS treat both as one background item, and the
  // registration failed ("Job is not allowed to bootstrap"). The App's agent has a label of its own.
  it("runs the App's own program as Node with the boot script, under a label of its own", () => {
    expect(value("Label")).toBe(APP_SERVICE_LABEL);
    expect(value("Label")).not.toBe(SUPERVISOR_LABEL);
    expect(APP_SERVICE_PLIST).toBe(`${APP_SERVICE_LABEL}.plist`);
    // launchd starts the launcher, which execs the App's own program (see the next describe).
    expect(value("BundleProgram")).toBe(`Contents/MacOS/${SERVICE_LAUNCHER}`);
    const args = [...plistXml.slice(plistXml.indexOf("<array>"), plistXml.indexOf("</array>")).matchAll(/<string>([^<]*)<\/string>/g)].map((m) => m[1]);
    expect(args).toEqual([builder.productName, "-e", AGENT_BOOT_EVAL]);
    expect(value("ELECTRON_RUN_AS_NODE")).toBe("1");
    expect(plistXml).toMatch(/<key>KeepAlive<\/key><true\/>/);
    // 同一个 App 给每个用户用：plist 里不能有用户目录。
    expect(plistXml).not.toMatch(/\/Users\/|Application Support/);
  });

  it("is packed where SMAppService looks for it, next to the boot script, with a local network purpose", () => {
    expect(builder.mac.extraFiles).toContainEqual({ from: "assets/LaunchAgents", to: "Library/LaunchAgents" });
    expect(builder.mac.extraResources).toContainEqual({ from: "dist/agent-boot.cjs", to: "agent-boot.cjs" });
    expect(builder.mac.extendInfo.NSLocalNetworkUsageDescription).toMatch(/local network/);
    expect(builder.afterSign).toBe("scripts/sign-app.cjs");
    // App 的程序要能当 Node 用（ELECTRON_RUN_AS_NODE）：不能关掉这个 fuse。
    expect(builder.electronFuses?.runAsNode).not.toBe(false);
  });
});

// 2026-12-11: macOS pins the cdhash of BundleProgram (the App has no Team ID). With the App's own program there, every App
// update made launchd refuse the service the next time it started it (a restart of the Mac). The launcher's bytes do not
// change between versions; it execs the App's program, which may change.
describe("the launcher that launchd starts", () => {
  const source = readFileSync(join(DESKTOP, "native", "service-launcher.c"), "utf8");
  const build = readFileSync(join(DESKTOP, "scripts", "build.mjs"), "utf8");

  it("execs the App's own program by the product name", () => {
    expect(/#define APP_PROGRAM "([^"]+)"/.exec(source)?.[1]).toBe(builder.productName);
    expect(source).toMatch(/execv\(target, argv\)/);
  });

  it("is built with fixed flags and packed into Contents/MacOS", () => {
    expect(builder.mac.extraFiles).toContainEqual({ from: `dist/${SERVICE_LAUNCHER}`, to: `MacOS/${SERVICE_LAUNCHER}` });
    expect(build).toContain(`join(dist, "${SERVICE_LAUNCHER}")`);
    // Without these the bytes change with the SDK or carry a temporary file name.
    for (const flag of ["-mmacosx-version-min=13.0", "-Wl,-platform_version,macos,13.0,13.0", "-Wl,-S", "-Wl,-x"]) expect(build).toContain(flag);
  });
});

describe("serviceFingerprint", () => {
  const CONTENTS = "/Applications/Bytezard Lead.app/Contents";
  const plistWith = (program: string) => Buffer.from(plistXml.replace(/(<key>BundleProgram<\/key>\s*<string>)[^<]*/, `$1${program}`));
  const codesign = (cdhash: string) => vi.fn(() => `Executable=…\nIdentifier=service-launcher\nCDHash=${cdhash}\nSignature size=4442\n`);

  it("is the cdhash of BundleProgram and the SHA-256 of the plist", () => {
    const run = codesign("dfde09aa426fa306179e05790d356b3b48fbc230");
    const read = vi.fn(() => Buffer.from(plistXml));
    const fingerprint = serviceFingerprint(CONTENTS, read, run);
    expect(fingerprint).toMatch(/^dfde09aa426fa306179e05790d356b3b48fbc230:[0-9a-f]{64}$/);
    expect(read).toHaveBeenCalledWith(join(CONTENTS, "Library", "LaunchAgents", APP_SERVICE_PLIST));
    expect(run).toHaveBeenCalledWith("/usr/bin/codesign", ["-d", "--verbose=3", join(CONTENTS, "MacOS", SERVICE_LAUNCHER)]);
    // Another plist, another fingerprint.
    expect(serviceFingerprint(CONTENTS, () => Buffer.from(`${plistXml}\n`), run)).not.toBe(fingerprint);
  });

  it("is null when it cannot tell", () => {
    const run = codesign("dfde09aa426fa306179e05790d356b3b48fbc230");
    expect(serviceFingerprint(CONTENTS, () => { throw new Error("ENOENT"); }, run)).toBeNull();
    expect(serviceFingerprint(CONTENTS, () => Buffer.from(plistXml), () => "code object is not signed at all")).toBeNull();
    for (const program of ["Contents/MacOS/..", "Contents/Resources/x", "/usr/bin/env", "Contents/MacOS/a/b"]) {
      expect(serviceFingerprint(CONTENTS, () => plistWith(program), run)).toBeNull();
    }
  });

  it("comes with the App's service", () => {
    const app = { getLoginItemSettings: vi.fn(() => ({ status: "enabled" })), setLoginItemSettings: vi.fn() };
    expect(electronAppService(app as never, true, "darwin", () => "", () => "fp")!.fingerprint!()).toBe("fp");
  });
});

describe("electronAppService", () => {
  it("is only there in a packaged App on macOS", () => {
    const app = { getLoginItemSettings: vi.fn(), setLoginItemSettings: vi.fn() };
    expect(electronAppService(app as never, false, "darwin")).toBeNull();
    expect(electronAppService(app as never, true, "linux")).toBeNull();
  });

  it("registers and unregisters the agent service by the plist name, and reads the status back", () => {
    let status = "not-registered";
    const app = {
      getLoginItemSettings: vi.fn(() => ({ status })),
      setLoginItemSettings: vi.fn((options: { openAtLogin: boolean }) => { status = options.openAtLogin ? "requires-approval" : "not-registered"; }),
    };
    const service = electronAppService(app as never, true, "darwin")!;
    expect(service.status()).toBe("not_registered");
    expect(service.register()).toBe("requires_approval");
    expect(app.setLoginItemSettings).toHaveBeenLastCalledWith({ type: "agentService", serviceName: APP_SERVICE_PLIST, openAtLogin: true });
    expect(service.unregister()).toBe("not_registered");
    expect(app.setLoginItemSettings).toHaveBeenLastCalledWith({ type: "agentService", serviceName: APP_SERVICE_PLIST, openAtLogin: false });
    expect(app.getLoginItemSettings).toHaveBeenCalledWith({ type: "agentService", serviceName: APP_SERVICE_PLIST });
  });

  // v1.16.3 (2026-11-30): the registration did not take and the install only knew "not_registered".
  it("says why when the registration does not take, with what the system log says", () => {
    const app = { getLoginItemSettings: vi.fn(() => ({ status: "not-registered" })), setLoginItemSettings: vi.fn() };
    const diagnose = vi.fn(() => "smd: com.bytezard.plc.supervisor: Service cannot load in requested session");
    const service = electronAppService(app as never, true, "darwin", diagnose)!;
    expect(() => service.register()).toThrow(
      `SMAppService did not register ${APP_SERVICE_PLIST} (status: not_registered):\nsmd: com.bytezard.plc.supervisor: Service cannot load in requested session`,
    );
    expect(diagnose).toHaveBeenCalledTimes(1);
    // The answer to desktop-install carries the reason.
    expect(JSON.parse(answerAppServiceRequest('{"request":"app_service","id":4,"action":"register"}', service)!))
      .toMatchObject({ ok: false, error: expect.stringContaining("Service cannot load") });
  });

  it("reads only the lines about Bytezard from the system log", () => {
    const run = vi.fn(() => [
      "2026-11-30 16:44:27.6 E  smd[512] something about com.example.other",
      "2026-11-30 16:44:27.7 E  smd[512] Could not register com.bytezard.plc.supervisor: error 5",
      "",
    ].join("\n"));
    expect(smAppServiceLogReason(run)).toBe("2026-11-30 16:44:27.7 E  smd[512] Could not register com.bytezard.plc.supervisor: error 5");
    expect((run.mock.calls[0] as unknown as [string, string[]])[0]).toBe("/usr/bin/log");
    expect(smAppServiceLogReason(() => { throw new Error("log: not permitted"); })).toBe("");
  });

  it("maps an unknown status to not_found", () => {
    expect(normalizeStatus("enabled")).toBe("enabled");
    expect(normalizeStatus(undefined)).toBe("not_found");
    expect(normalizeStatus("weird")).toBe("not_found");
  });
});

describe("answerAppServiceRequest", () => {
  const service: AppService = { status: () => "enabled", register: () => "enabled", unregister: () => "not_registered" };

  it("answers requests with the same id and ignores progress lines", () => {
    expect(JSON.parse(answerAppServiceRequest('{"request":"app_service","id":7,"action":"unregister"}', service)!))
      .toEqual({ reply: "app_service", id: 7, ok: true, status: "not_registered" });
    expect(answerAppServiceRequest('{"step":"launchd","state":"running","message":"x"}', service)).toBeNull();
    expect(answerAppServiceRequest("not json", service)).toBeNull();
  });

  it("says why when it cannot do it", () => {
    const broken: AppService = { ...service, register: () => { throw new Error("Operation not permitted"); } };
    expect(JSON.parse(answerAppServiceRequest('{"request":"app_service","id":1,"action":"register"}', broken)!))
      .toEqual({ reply: "app_service", id: 1, ok: false, error: "Operation not permitted" });
    expect(JSON.parse(answerAppServiceRequest('{"request":"app_service","id":2,"action":"delete"}', service)!))
      .toMatchObject({ ok: false, error: "unknown action: delete" });
    expect(JSON.parse(answerAppServiceRequest('{"request":"app_service","id":3,"action":"status"}', null)!))
      .toMatchObject({ ok: false });
  });
});
