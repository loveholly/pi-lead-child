// 工单 #789：按系统分的小差异。macOS 上每一项都是改动以前写死的值。
import { describe, expect, it } from "vitest";
import {
  claudeSandboxTmpDir, credentialStore, defaultLoginShell, devSecretServiceName, hostShell, psAllProcessesArgs, serviceManagerName,
} from "../src/platform.js";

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

// 工单 #801：doctor 的凭证类检查从这里取存储的名字和写入命令。
describe("credentialStore", () => {
  it("is the Keychain on macOS, written with the keychain-secrets script", () => {
    const store = credentialStore("darwin");
    expect(store.name).toBe("Keychain");
    expect(store.sourceTag).toBe("keychain");
    expect(store.setCommand("TYPESAFE_API_KEY")).toBe("bash ~/.agents/skills/keychain-secrets/keychain-secrets.sh set TYPESAFE_API_KEY");
    expect(serviceManagerName("darwin")).toBe("launchd");
  });

  it("is Secret Service on Linux, written with secret-tool under the names the daemon reads", () => {
    const store = credentialStore("linux");
    expect(store.name).toBe("Secret Service");
    expect(store.sourceTag).toBe("Secret Service");
    expect(devSecretServiceName("TYPESAFE_API_KEY")).toBe("dev-secret:TYPESAFE_API_KEY");
    expect(store.setCommand("TYPESAFE_API_KEY"))
      .toBe('secret-tool store --label "dev-secret:TYPESAFE_API_KEY" service dev-secret:TYPESAFE_API_KEY account "$USER"');
    expect(store.setCommand("TYPESAFE_API_KEY")).not.toMatch(/keychain/i);
    expect(serviceManagerName("linux")).toBe("systemd");
  });
});
