// 工单 #789：Linux 上沙箱不能用时，命令不跑、报错写明原因和改法，不退回没有沙箱的执行。
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sandboxPolicy } from "@pi-lead-child/core";
import { tempDir } from "@pi-lead-child/core/testing";
import { linuxSandboxBlockers, probeBubblewrap, resetSandboxForTests, sandboxedBashOperations } from "../src/sandbox/bash.js";

describe("probeBubblewrap", () => {
  it("does nothing on macOS", () => {
    expect(probeBubblewrap("darwin", () => { throw new Error("must not run"); })).toBeNull();
  });

  it("passes when bwrap can create the namespaces", () => {
    const calls: string[][] = [];
    expect(probeBubblewrap("linux", (_file, args) => { calls.push(args); return { status: 0, stderr: "" }; })).toBeNull();
    expect(calls[0]).toEqual(expect.arrayContaining(["--unshare-user", "--unshare-net"]));
  });

  it("explains a blocked user namespace and the AppArmor fix", () => {
    const problem = probeBubblewrap("linux", () => ({ status: 1, stderr: "bwrap: setting up uid map: Permission denied\n" }))!;
    expect(problem).toContain("bwrap: setting up uid map: Permission denied");
    expect(problem).toContain("kernel.apparmor_restrict_unprivileged_userns=0");
    expect(problem).toContain("不会在沙箱外跑");
  });
});

describe("linuxSandboxBlockers", () => {
  it("treats a missing seccomp filter as a blocker, since Unix sockets would be open", () => {
    expect(linuxSandboxBlockers({ errors: [], warnings: [] })).toBeNull();
    expect(linuxSandboxBlockers({ errors: [], warnings: ["ripgrep is outdated"] })).toBeNull();
    const problem = linuxSandboxBlockers({ errors: [], warnings: ["seccomp not available - unix socket access not restricted"] })!;
    expect(problem).toContain("seccomp not available");
    expect(problem).toContain("plc.sock");
    expect(linuxSandboxBlockers({ errors: ["socat not installed"], warnings: [] })).toContain("socat not installed");
  });
});

// 真的 sandbox-runtime，PATH 里没有 bwrap、socat、rg：命令没跑，报错写明装法。只在 Linux 上有意义。
describe.runIf(process.platform === "linux")("sandboxed bash without bubblewrap on Linux", () => {
  const savedPath = process.env.PATH;
  afterEach(async () => {
    process.env.PATH = savedPath;
    await resetSandboxForTests();
  });

  it("refuses to run the command and says what to install", async () => {
    const dir = tempDir("plc-sbx-nodeps-");
    await resetSandboxForTests();
    process.env.PATH = join(dir, "empty-bin");
    const ops = sandboxedBashOperations(() => sandboxPolicy({ role: "executor", writable: [dir], env: {}, home: dir, dataDir: join(dir, ".plc") }));
    const error = await ops.exec(`touch ${join(dir, "ran")}`, dir, { onData: () => {}, timeout: 10 }).then(() => null, (failure: Error) => failure);
    expect(error?.message).toMatch(/缺 bwrap（bubblewrap）/);
    expect(error?.message).toMatch(/apt-get install -y bubblewrap/);
    expect(error?.message).toMatch(/没有沙箱时不跑命令/);
    expect(existsSync(join(dir, "ran"))).toBe(false);
  });
});
