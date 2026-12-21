// 壳不 import core，数据目录的规则在 desktop/src/paths.ts 里写了一份。这里和 core 的 dataDir()、installRoot() 比：
// P0-8 改数据目录时只改了一处，这里就会失败。
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { dataDir, defaultDataDir, installRoot } from "@pi-lead-child/core";
import { tempDir } from "@pi-lead-child/core/testing";
import { APP_SERVICE_LABEL as SUPERVISOR_APP_SERVICE_LABEL, LAUNCHD_LABEL } from "@pi-lead-child/supervisor";
import { APP_SERVICE_LABEL, shellPaths, SUPERVISOR_LABEL } from "../src/paths.js";

const saved = { PLC_DATA_DIR: process.env.PLC_DATA_DIR, HOME: process.env.HOME };

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("shellPaths", () => {
  it("uses the same data folder and install root as core when PLC_DATA_DIR is set", () => {
    process.env.PLC_DATA_DIR = join(tempDir("plc-desktop-paths-"), "Application Support", "Bytezard Lead");
    const paths = shellPaths(process.env);
    expect(paths.dataDir).toBe(dataDir());
    expect(paths.installRoot).toBe(installRoot());
    expect(paths.current).toBe(join(installRoot(), "current"));
  });

  // 桌面版只在 macOS 上：和 core 的 macOS 缺省目录比。CI 在 Linux 上跑，core 的缺省那里是 XDG 目录。
  it("uses the same default data folder as core on macOS", () => {
    delete process.env.PLC_DATA_DIR;
    process.env.HOME = tempDir("plc-desktop-home-");
    expect(shellPaths(process.env, process.env.HOME).dataDir).toBe(defaultDataDir(process.env.HOME, "darwin"));
    if (process.platform === "darwin") expect(shellPaths(process.env, process.env.HOME).dataDir).toBe(dataDir());
  });

  // 工单 #810：Linux 的桌面端连 install-linux.sh 装在 XDG 数据目录里的服务。
  it("uses the same default data folder as core on Linux, with and without XDG_DATA_HOME", () => {
    expect(shellPaths({}, "/home/alice", "linux").dataDir).toBe(defaultDataDir("/home/alice", "linux", {}));
    expect(shellPaths({}, "/home/alice", "linux").dataDir).toBe("/home/alice/.local/share/bytezard-lead");
    const xdg = { XDG_DATA_HOME: "/data/alice" };
    expect(shellPaths(xdg, "/home/alice", "linux").dataDir).toBe(defaultDataDir("/home/alice", "linux", xdg));
    // A relative XDG_DATA_HOME is ignored (XDG Base Directory spec), as in core and install-linux.sh.
    const relative = { XDG_DATA_HOME: "data" };
    expect(shellPaths(relative, "/home/alice", "linux").dataDir).toBe(defaultDataDir("/home/alice", "linux", relative));
    expect(shellPaths({ PLC_DATA_DIR: "/srv/plc" }, "/home/alice", "linux").daemonSocket).toBe("/srv/plc/plc.sock");
    if (process.platform === "linux" && !process.env.PLC_DATA_DIR) {
      expect(shellPaths(process.env, process.env.HOME, "linux").dataDir).toBe(dataDir());
    }
  });

  it("looks at the same launchd plist as the supervisor", () => {
    expect(SUPERVISOR_LABEL).toBe(LAUNCHD_LABEL);
    expect(APP_SERVICE_LABEL).toBe(SUPERVISOR_APP_SERVICE_LABEL);
    expect(shellPaths({}, "/Users/alice").supervisorPlist).toBe(`/Users/alice/Library/LaunchAgents/${LAUNCHD_LABEL}.plist`);
  });

  it("puts the Electron user data in a shell folder below the data folder, not in its root", () => {
    const paths = shellPaths({ PLC_DATA_DIR: "/Users/alice/Library/Application Support/Bytezard Lead" });
    expect(paths.shellUserData).toBe("/Users/alice/Library/Application Support/Bytezard Lead/shell");
    expect(paths.leadNameFile.startsWith(`${paths.shellUserData}/`)).toBe(true);
    expect(paths.daemonSocket).toBe("/Users/alice/Library/Application Support/Bytezard Lead/plc.sock");
    expect(paths.installStateFile).toBe("/Users/alice/Library/Application Support/Bytezard Lead/runtime/install-state.json");
  });
});
