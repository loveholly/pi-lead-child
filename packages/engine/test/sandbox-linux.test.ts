// 工单 #789：Linux 上沙箱不能用时，命令不跑、报错写明原因和改法，不退回没有沙箱的执行。
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sandboxPolicy } from "@pi-lead-child/core";
import { tempDir } from "@pi-lead-child/core/testing";
import { BwrapSetupGate, bwrapRacedPath, linuxSandboxBlockers, probeBubblewrap, resetSandboxForTests, sandboxedBashOperations } from "../src/sandbox/bash.js";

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

// 工单 #817：重跑时日志写明哪个路径被别的进程删了。绑定以后的报错写的是沙箱里的路径（带 /newroot），换成主机上的路径。
describe("bwrapRacedPath", () => {
  it.each([
    ["bwrap: Can't get type of source /home/alice/.config/fish: No such file or directory\n", "/home/alice/.config/fish"],
    ["bwrap: Can't find source /home/alice/work/acme/.gitconfig: No such file or directory\n", "/home/alice/work/acme/.gitconfig"],
    ["bwrap: Can't bind mount /oldroot/dev/null on /newroot/home/alice/.local/share/keyrings: Unable to remount destination "
      + "\"/newroot/home/alice/.local/share/keyrings\" with correct flags: No such file or directory\n", "/home/alice/.local/share/keyrings"],
    ["bwrap: Can't bind mount /oldroot/dev/null on /newroot/home/alice/work/acme/.gitconfig: Unable to find "
      + "\"/newroot/home/alice/work/acme/.gitconfig\" in mount table\n", "/home/alice/work/acme/.gitconfig"],
  ])("finds the host path in %s", (message, path) => {
    expect(bwrapRacedPath(message)).toBe(path);
  });

  it("returns null for other bwrap errors", () => {
    expect(bwrapRacedPath("bwrap: setting up uid map: Permission denied\n")).toBeNull();
  });
});

// 真的 sandbox-runtime，PATH 里没有 bwrap、socat、rg：命令没跑，报错写明装法。只在 Linux 上有意义。
// 2026-12-21 CI：别的进程删掉了它刚建的占位文件，bubblewrap 建沙箱时报「Can't get type of source」，命令没有运行。
// 这一种启动失败的输出被扣住、重跑；命令自己的输出和别的 bwrap 报错照原样交出去。
describe("BwrapSetupGate", () => {
  const collect = () => {
    const out: string[] = [];
    return { out, gate: new BwrapSetupGate((data) => out.push(data.toString())) };
  };

  it("holds a mount-source race and tells it apart", () => {
    const { out, gate } = collect();
    gate.push(Buffer.from("bwrap: Can't get type of source /home/alice/.config/fish: No such file or directory\n"));
    expect(out).toEqual([]);
    expect(gate.isSetupRace()).toBe(true);
  });

  // 工单 #816，2026-12-21 PR #161、#162 的 CI：同一个竞争晚一步发生。bubblewrap 已经把 /dev/null 绑到占位文件上，
  // 别的进程这时删掉了主机上的占位文件，绑定跟着脱落，bubblewrap 重新挂载或者查挂载表时找不到它。报错原文照抄。
  it.each([
    "bwrap: Can't bind mount /oldroot/dev/null on /newroot/home/alice/.local/share/keyrings: Unable to remount destination "
      + "\"/newroot/home/alice/.local/share/keyrings\" with correct flags: No such file or directory\n",
    "bwrap: Can't bind mount /oldroot/dev/null on /newroot/home/alice/work/acme/.gitconfig: Unable to find "
      + "\"/newroot/home/alice/work/acme/.gitconfig\" in mount table\n",
  ])("holds a mount point that vanished after the bind, and calls it a race: %s", (message) => {
    const { out, gate } = collect();
    gate.push(Buffer.from(message));
    expect(out).toEqual([]);
    expect(gate.isSetupRace()).toBe(true);
  });

  it("does not call a remount refused for another reason a race", () => {
    const { gate } = collect();
    gate.push(Buffer.from("bwrap: Can't bind mount /oldroot/dev/null on /newroot/home/alice/.bashrc: Unable to remount destination "
      + "\"/newroot/home/alice/.bashrc\" with correct flags: Operation not permitted\n"));
    expect(gate.isSetupRace()).toBe(false);
  });

  it("passes other bwrap errors through when flushed, and does not call them a race", () => {
    const { out, gate } = collect();
    gate.push(Buffer.from("bwrap: setting up uid map: Permission denied\n"));
    expect(gate.isSetupRace()).toBe(false);
    gate.flush();
    expect(out).toEqual(["bwrap: setting up uid map: Permission denied\n"]);
  });

  it("forwards a command's own output at once and never holds it", () => {
    const { out, gate } = collect();
    gate.push(Buffer.from("hello\n"));
    gate.push(Buffer.from("bwrap: Can't get type of source /x: No such file or directory\n"));
    expect(out).toEqual(["hello\n", "bwrap: Can't get type of source /x: No such file or directory\n"]);
    expect(gate.isSetupRace()).toBe(false);
  });
});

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
