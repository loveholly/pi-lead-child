// 工单 #809：每次执行自己的 $TMPDIR（src/run-temp.ts）。
import { chmodSync, existsSync, lstatSync, mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ensureRunTempDir, RUN_TEMP_ROOT_ENV, runTempDir, runTempRoot, sandboxPolicy } from "../src/index.js";
import { tempDir } from "../testing/temp-dirs.js";

const LIVE_DATA_DIR = "/Users/alice/Library/Application Support/Bytezard Lead";

describe("runTempRoot", () => {
  it("is a short path under /tmp, one per data dir and user, without spaces", () => {
    const live = runTempRoot(LIVE_DATA_DIR, {});
    const dev = runTempRoot("/Users/alice/.plc-dev", {});
    expect(live).toMatch(new RegExp(`^/tmp/plc-run-${process.getuid!()}/[0-9a-f]{8}$`));
    expect(dev).not.toBe(live);
    expect(runTempRoot(LIVE_DATA_DIR, {})).toBe(live);
    // Claude Code 在 <目录>/claude-<uid> 下放命令的 $TMPDIR，沙箱在 <目录> 下开 srt-mux-<pid>-<n>.sock：
    // 真实路径（/private/tmp/...）加上这些也要远低于 macOS socket 路径的 103 字节。
    const socket = `/private${runTempDir({ itemId: 99_999, runId: 9_999_999 }, live)}/srt-mux-99999-99.sock`;
    expect(Buffer.byteLength(socket)).toBeLessThanOrEqual(80);
    expect(live).not.toMatch(/\s/);
  });

  it("uses PLC_RUN_TEMP_ROOT when it is set", () => {
    expect(runTempRoot(LIVE_DATA_DIR, { [RUN_TEMP_ROOT_ENV]: "/srv/plc-tmp" })).toBe("/srv/plc-tmp");
  });
});

describe("ensureRunTempDir", () => {
  it("creates a private dir per run and returns its real path", () => {
    const root = join(tempDir("plc-run-temp-"), "root");
    const a = ensureRunTempDir({ itemId: 807, runId: 10 }, root)!;
    const b = ensureRunTempDir({ itemId: 808, runId: 11 }, root)!;
    expect(a).toBe(join(realpathSync(root), "807-10"));
    expect(b).toBe(join(realpathSync(root), "808-11"));
    for (const path of [root, a, b]) expect(lstatSync(path).mode & 0o777).toBe(0o700);
    // 同一个执行再来一次（暂停后恢复）：同一个目录，里面的文件还在。
    mkdirSync(join(a, "base"));
    expect(ensureRunTempDir({ itemId: 807, runId: 10 }, root)).toBe(a);
    expect(existsSync(join(a, "base"))).toBe(true);
  });

  it("tightens a root that others could write", () => {
    const root = join(tempDir("plc-run-temp-"), "root");
    mkdirSync(root, { mode: 0o777 });
    chmodSync(root, 0o777);
    expect(ensureRunTempDir({ itemId: 1, runId: 1 }, root)).not.toBeNull();
    expect(lstatSync(root).mode & 0o777).toBe(0o700);
  });

  it("refuses a run dir that is a symbolic link", () => {
    const base = tempDir("plc-run-temp-");
    const root = join(base, "root");
    mkdirSync(root, { mode: 0o700 });
    mkdirSync(join(base, "elsewhere"));
    symlinkSync(join(base, "elsewhere"), join(root, "1-2"));
    expect(ensureRunTempDir({ itemId: 1, runId: 2 }, root)).toBeNull();
  });
});

describe("the sandbox policy", () => {
  it("lets commands write the run temp root", () => {
    const home = "/Users/alice";
    const policy = sandboxPolicy({
      role: "executor", writable: [], home, dataDir: `${home}/.pi-lead-child`, platform: "darwin",
      env: { [RUN_TEMP_ROOT_ENV]: "/srv/plc-tmp" },
    });
    expect(policy.allowWrite).toContain("/srv/plc-tmp");
  });
});
