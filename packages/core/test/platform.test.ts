// 工单 #789：按系统分的小差异。macOS 上每一项都是改动以前写死的值。
import { describe, expect, it } from "vitest";
import { claudeSandboxTmpDir, defaultLoginShell, hostShell, psAllProcessesArgs } from "../src/platform.js";

describe("hostShell", () => {
  it("is /bin/zsh on macOS, whatever $SHELL says", () => {
    expect(hostShell("darwin", { SHELL: "/opt/homebrew/bin/fish" }, () => true)).toBe("/bin/zsh");
  });

  it("is the user's $SHELL on Linux when it runs, otherwise /bin/bash", () => {
    expect(hostShell("linux", { SHELL: "/usr/bin/zsh" }, () => true)).toBe("/usr/bin/zsh");
    expect(hostShell("linux", { SHELL: "/usr/bin/zsh" }, () => false)).toBe("/bin/bash");
    expect(hostShell("linux", { SHELL: "zsh" }, () => true)).toBe("/bin/bash");
    expect(hostShell("linux", {}, () => true)).toBe("/bin/bash");
    expect(defaultLoginShell("darwin")).toBe("/bin/zsh");
    expect(defaultLoginShell("linux")).toBe("/bin/bash");
  });
});

describe("psAllProcessesArgs", () => {
  it("uses the BSD form on macOS and the procps form on Linux", () => {
    expect(psAllProcessesArgs("pid=,command=", {}, "darwin")).toEqual(["-axo", "pid=,command="]);
    expect(psAllProcessesArgs("command=", { wide: true }, "darwin")).toEqual(["-axww", "-o", "command="]);
    expect(psAllProcessesArgs("pid=,command=", {}, "linux")).toEqual(["-eo", "pid=,command="]);
    expect(psAllProcessesArgs("command=", { wide: true }, "linux")).toEqual(["-eww", "-o", "command="]);
  });
});

describe("claudeSandboxTmpDir", () => {
  it("is under /private/tmp on macOS and /tmp on Linux", () => {
    expect(claudeSandboxTmpDir(501, "darwin")).toBe("/private/tmp/claude-501");
    expect(claudeSandboxTmpDir(1000, "linux")).toBe("/tmp/claude-1000");
  });
});
