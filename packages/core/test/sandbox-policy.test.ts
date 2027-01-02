import { describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { promisify } from "node:util";
import { join } from "node:path";
import { tempDir } from "../testing/temp-dirs.js";
import {
  homeGitRepoFindArgs, LINUX_SANDBOX_COMMANDS, reposFromFindOutput, resetHomeGitRepoCacheForTests, sandboxDenyWriteHome, SANDBOX_DENY_WRITE_HOME_LINUX, SANDBOX_DENY_READ_HOME_LINUX,
  sandboxDependencyProblem, scanHomeGitRepos, warmHomeGitRepos,
} from "../src/sandbox-policy.js";
import {
  claudeSandboxSettings, deniedHomeWritesIn, parseSecretHosts, SANDBOX_DENY_WRITE_HOME, sandboxDenyWriteHomeLabels, SANDBOX_DEFAULT_DOMAINS, SANDBOX_EXTRA_DOMAINS_ENV, SANDBOX_SECRET_HOSTS_ENV,
  sandboxAllowedDomains, sandboxCacheEnv, sandboxEnv, SANDBOX_MOUNT_POINT_DIR_ENV, sandboxMountPointDir, sandboxPolicy,
  ensureSandboxDirectories, SANDBOX_DENY_WRITE_HOME_DIRECTORIES, SANDBOX_DENY_WRITE_HOME_MACOS_ONLY, sandboxWriteBlocker, sandboxRuntimeConfig, sandboxSecrets, sandboxToolNote,
} from "../src/sandbox-policy.js";

// Lead 要写这些路径时直接走 run_on_host（lead 的 hands.ts）：判断和清单都从 SANDBOX_DENY_WRITE_HOME 来。
describe("deniedHomeWritesIn", () => {
  const home = "/Users/alice";

  it("labels every entry of SANDBOX_DENY_WRITE_HOME once, in order", () => {
    const labels = sandboxDenyWriteHomeLabels("darwin");
    expect(labels).toHaveLength(SANDBOX_DENY_WRITE_HOME.length);
    expect(labels).toContain("~/.pi");
    expect(labels).toContain("~/Library/LaunchAgents");
    expect(labels).toContain("任何仓库的 .git/hooks");
  });

  it("finds the entries a path, a command or its output names, with ~, $HOME and ${HOME} expanded", () => {
    expect(deniedHomeWritesIn(`${home}/.pi/agent/extensions/demo`, home)).toEqual(["~/.pi"]);
    expect(deniedHomeWritesIn("mv ~/.pi/agent/x ~/.claude/y", home)).toEqual(["~/.claude", "~/.pi"]);
    expect(deniedHomeWritesIn('echo x >> "$HOME/.zshrc"', home)).toEqual(["~/.zshrc"]);
    expect(deniedHomeWritesIn("cp a ${HOME}/Library/LaunchAgents/com.example.plist", home)).toEqual(["~/Library/LaunchAgents"]);
    expect(deniedHomeWritesIn(`${home}/Workspace/app/.git/hooks/pre-commit`, home)).toEqual(["任何仓库的 .git/hooks"]);
    expect(deniedHomeWritesIn(`${home}/Library/Caches/com.example.app.ShipIt/update.zip`, home)).toEqual(["~/Library/Caches/*.ShipIt"]);
    expect(deniedHomeWritesIn(`'${home}/Library/Application Support/Code/User/settings.json'`, home))
      .toEqual(["~/Library/Application Support/Code/User"]);
  });

  it("does not match a longer name, another home, or a path outside home", () => {
    expect(deniedHomeWritesIn(`${home}/.pip/x`, home)).toEqual([]);
    expect(deniedHomeWritesIn(`${home}/.claude.json`, home)).toEqual([]);
    expect(deniedHomeWritesIn("/Users/bob/.pi/x", home)).toEqual([]);
    expect(deniedHomeWritesIn("/repo/.pi/x", home)).toEqual([]);
    expect(deniedHomeWritesIn("$HOMEDIR/.pi/x", home)).toEqual([]);
  });
});

describe("sandboxPolicy", () => {
  const home = "/Users/someone";

  // 2026-10-28 用户：「Fairy 和执行者的命令能写整个 home、能读各个 CLI 自己的登录文件，只挡绕出沙箱的路径、私钥和 plc
  // 自己的账本密钥」。
  it("writes home, the run's own directories and the temp dirs, and blocks paths that run outside the sandbox", () => {
    const policy = sandboxPolicy({
      role: "executor", writable: ["/repo.plc-workspaces/item-1", "relative/path"], home, dataDir: `${home}/.pi-lead-child`, platform: "darwin",
      env: { PATH: `/usr/bin:${home}/.local/bin:${home}/.nvm/versions/node/v24/bin` },
    });
    expect(policy.allowWrite).toEqual(expect.arrayContaining([home, "/repo.plc-workspaces/item-1", "/tmp"]));
    // 相对路径没有意义（不知道相对谁），丢掉。
    expect(policy.allowWrite.some((path) => path.includes("relative/path"))).toBe(false);
    for (const path of [".zshrc", ".zshenv", ".gitconfig", "**/.git/hooks", "**/.git/config", ".claude", ".pi", "Library/LaunchAgents"]) {
      expect(policy.denyWrite).toContain(`${home}/${path}`);
    }
    // home 下的 PATH 目录（放一个假的 git 就等于逃出沙箱），plc 的账本和配置。
    expect(policy.denyWrite).toEqual(expect.arrayContaining([
      `${home}/.local/bin`, `${home}/.nvm/versions/node/v24/bin`, `${home}/.pi-lead-child/plc.db`, `${home}/.pi-lead-child/config.json`,
    ]));
    expect(policy.denyWrite).not.toContain("/usr/bin");
    expect(policy.denyWrite).not.toContain(`${home}/.pi-lead-child/lead-scratch`);
  });

  it("reads CLI logins, and denies private keys and the data dir's secrets", () => {
    const policy = sandboxPolicy({ role: "lead", writable: [], home, dataDir: "/data", env: {}, platform: "darwin" });
    expect(policy.denyRead).toEqual(expect.arrayContaining([`${home}/.ssh/id_*`, `${home}/.gnupg`, `${home}/Library/Keychains`]));
    for (const path of [".ssh", ".aws", ".config/gh/hosts.yml", ".netrc", ".kube", ".config/acme"]) {
      expect(policy.denyRead).not.toContain(`${home}/${path}`);
    }
    expect(policy.denyRead).toEqual(expect.arrayContaining(["/data/config.json", "/data/cli-credential.json", "/data/connections.key", "/data/shell-pairing.key", "/data/phone-access", "/data/gateway-providers"]));
    // 账本本身能读：Lead 排查问题要用。
    expect(policy.denyRead).not.toContain("/data/plc.db");
  });

  it("refuses edit and write on the same boundary", () => {
    const policy = sandboxPolicy({
      role: "lead", writable: [], home, dataDir: `${home}/.pi-lead-child`, env: { PATH: `/usr/bin:${home}/.local/bin` },
    });
    expect(sandboxWriteBlocker(policy, `${home}/.config/clime/credentials.json`)).toBeNull();
    expect(sandboxWriteBlocker(policy, `${home}/Workspace/app/src/a.ts`)).toBeNull();
    expect(sandboxWriteBlocker(policy, `${home}/.pi-lead-child/lead-scratch/a.py`)).toBeNull();
    for (const path of [
      `${home}/.zshrc`, `${home}/.local/bin/git`, `${home}/Workspace/app/.git/hooks/pre-commit`, `${home}/Workspace/app/.git/config`,
      `${home}/.pi-lead-child/config.json`, `${home}/.claude/settings.json`, "/etc/hosts",
    ]) {
      expect(sandboxWriteBlocker(policy, path), path).not.toBeNull();
    }
  });

  it("adds the user's extra domains to the defaults", () => {
    expect(sandboxAllowedDomains({})).toEqual([...SANDBOX_DEFAULT_DOMAINS]);
    const domains = sandboxAllowedDomains({ [SANDBOX_EXTRA_DOMAINS_ENV]: " git.corp.example , github.com,," });
    expect(domains).toContain("git.corp.example");
    expect(domains.filter((domain) => domain === "github.com")).toHaveLength(1);
  });

  it("maps to Claude Code settings that never run commands outside the sandbox", () => {
    const settings = claudeSandboxSettings(sandboxPolicy({ role: "executor", writable: ["/w"], home, env: {} })) as {
      sandbox: { enabled: boolean; autoAllowBashIfSandboxed: boolean; allowUnsandboxedCommands: boolean;
        enableWeakerNetworkIsolation: boolean; credentials?: unknown;
        filesystem: { allowWrite: string[]; denyRead: string[] };
        network: { allowedDomains: string[]; allowLocalBinding: boolean; tlsTerminate?: unknown } };
    };
    expect(settings.sandbox.enabled).toBe(true);
    expect(settings.sandbox.autoAllowBashIfSandboxed).toBe(true);
    expect(settings.sandbox.allowUnsandboxedCommands).toBe(false);
    // gh 这类 Go 写的工具在 macOS 上要用 trustd 验证证书。
    expect(settings.sandbox.enableWeakerNetworkIsolation).toBe(true);
    expect(settings.sandbox.filesystem.allowWrite).toContain("/w");
    expect(settings.sandbox.filesystem.denyRead).toContain(`${home}/.ssh/id_*`);
    expect(settings.sandbox.network.allowedDomains).toContain("github.com");
    // 执行者跑测试要起本机服务。
    expect(settings.sandbox.network.allowLocalBinding).toBe(true);
    // 没有密钥时不打开 TLS 终止，也没有 credentials。
    expect(settings.sandbox.network).not.toHaveProperty("tlsTerminate");
    expect(settings.sandbox).not.toHaveProperty("credentials");
  });

  it("maps to the sandbox-runtime config shape", () => {
    const config = sandboxRuntimeConfig(sandboxPolicy({ role: "reviewer", writable: ["/w"], home, env: {} }));
    expect(config.filesystem.allowWrite).toContain("/w");
    // /w 不是 git 仓库：没有为它另加的 git 目录；home 下的那些照旧挡。
    expect(config.filesystem.denyWrite).toContain(`${home}/.zshrc`);
    expect(config.filesystem.denyWrite.some((path) => path.startsWith("/w"))).toBe(false);
    expect(config.network.deniedDomains).toEqual([]);
    expect(config.network.allowLocalBinding).toBe(true);
    expect(config.enableWeakerNetworkIsolation).toBe(true);
  });

  // 2026-10-28：网关在本机端口上，本机网页能自动配对。Lead 的命令连不了本机端口；执行者、核查员能（测试要起服务）。
  it("keeps Lead off local ports and gives only executors the ssh-agent", () => {
    const env = { SSH_AUTH_SOCK: "/private/tmp/agent.sock" };
    expect(sandboxPolicy({ role: "lead", writable: [], home, env }).allowLocalBinding).toBe(false);
    expect(sandboxPolicy({ role: "lead", writable: [], home, env }).allowUnixSockets).toEqual([]);
    expect(sandboxPolicy({ role: "executor", writable: [], home, env }).allowUnixSockets).toEqual(["/private/tmp/agent.sock"]);
    expect(sandboxPolicy({ role: "reviewer", writable: [], home, env }).allowUnixSockets).toEqual([]);
    expect(sandboxPolicy({ role: "executor", writable: [], home, env: { SSH_AUTH_SOCK: "relative.sock" } }).allowUnixSockets).toEqual([]);
  });
});

// 2026-10-28 用户：「让它读不到真正的内容，但是当他调用某些工具要用到环境变量却又可以」。
describe("secrets in the sandbox", () => {
  const home = "/Users/someone";

  it("masks a secret bound to hosts and withholds one with no host", () => {
    const env = {
      GH_TOKEN: "ghp_x", AM_API_KEY: "am", MY_SERVICE_TOKEN: "t", PATH: "/usr/bin", EMPTY_TOKEN: "",
      [SANDBOX_SECRET_HOSTS_ENV]: "MY_SERVICE_TOKEN=api.my-service.example, *.my-service.example",
    };
    const secrets = sandboxSecrets(env);
    expect(secrets.masked).toEqual([
      { name: "GH_TOKEN", injectHosts: ["github.com", "*.github.com", "*.githubusercontent.com"] },
      { name: "MY_SERVICE_TOKEN", injectHosts: ["api.my-service.example", "*.my-service.example"] },
    ]);
    // 没绑定主机：不知道该发给谁，就不给。空值没有要保护的东西。
    expect(secrets.withheld).toEqual(["AM_API_KEY"]);
  });

  it("lets the user rebind a well-known secret and drops hosts that would mean anywhere", () => {
    const bound = parseSecretHosts("GH_TOKEN=git.corp.example;BAD=*,*.com,http://x.example/a, ok.example;=x;9X=a.example");
    expect(bound.get("GH_TOKEN")).toEqual(["git.corp.example"]);
    expect(bound.get("BAD")).toEqual(["ok.example"]);
    expect(bound.has("9X")).toBe(false);
    expect(sandboxSecrets({ GH_TOKEN: "x", [SANDBOX_SECRET_HOSTS_ENV]: "GH_TOKEN=git.corp.example" }).masked)
      .toEqual([{ name: "GH_TOKEN", injectHosts: ["git.corp.example"] }]);
  });

  it("gives the read-only agent for outside requests no secrets", () => {
    const policy = sandboxPolicy({ role: "agent_task", writable: [], home, env: { GH_TOKEN: "x", AM_API_KEY: "y" } });
    expect(policy.maskedSecrets).toEqual([]);
    expect(policy.withheldSecrets).toEqual(["AM_API_KEY", "GH_TOKEN"]);
  });

  it("turns on TLS termination only when a secret is masked", () => {
    const policy = sandboxPolicy({ role: "executor", writable: [], home, env: { GH_TOKEN: "x", AM_API_KEY: "y" } });
    const claude = claudeSandboxSettings(policy) as {
      sandbox: { network: { tlsTerminate?: unknown }; credentials: { envVars: unknown[] } };
    };
    // GitHub 绑给了 GH_TOKEN，要终止；Go 模块代理这类主机不终止（gh、go 在 macOS 上不认沙箱的证书）。
    const tls = claude.sandbox.network.tlsTerminate as { excludeDomains: string[] };
    expect(tls.excludeDomains).toContain("proxy.golang.org");
    expect(tls.excludeDomains).not.toContain("github.com");
    expect(tls.excludeDomains).not.toContain("*.github.com");
    expect(claude.sandbox.credentials.envVars).toEqual([
      { name: "GH_TOKEN", mode: "mask", injectHosts: ["github.com", "*.github.com", "*.githubusercontent.com"] },
      { name: "AM_API_KEY", mode: "deny" },
    ]);
    const runtime = sandboxRuntimeConfig(policy);
    expect(runtime.network.tlsTerminate).toEqual(tls);
    expect(runtime.credentials?.envVars).toEqual(claude.sandbox.credentials.envVars);
    const withheldOnly = sandboxRuntimeConfig(sandboxPolicy({ role: "lead", writable: [], home, env: { AM_API_KEY: "y" } }));
    expect(withheldOnly.network).not.toHaveProperty("tlsTerminate");
    expect(withheldOnly.credentials?.envVars).toEqual([{ name: "AM_API_KEY", mode: "deny" }]);
  });

  it("keeps GitHub out of TLS termination when only an unrelated secret is masked", () => {
    const env = { MY_SERVICE_TOKEN: "t", [SANDBOX_SECRET_HOSTS_ENV]: "MY_SERVICE_TOKEN=api.my-service.example" };
    const runtime = sandboxRuntimeConfig(sandboxPolicy({ role: "lead", writable: [], home, env }));
    expect(runtime.network.tlsTerminate?.excludeDomains).toEqual(expect.arrayContaining(["github.com", "*.github.com"]));
  });

  it("tells the agent the names and hosts, never the values", () => {
    const note = sandboxToolNote(
      sandboxPolicy({ role: "lead", writable: [], home, env: { GH_TOKEN: "ghp_secretvalue", AM_API_KEY: "am-secret" } }),
      "临时目录",
    );
    expect(note).toContain("网络全开");
    expect(note).toContain("GH_TOKEN → github.com");
    expect(note).toContain("AM_API_KEY");
    expect(note).toContain(SANDBOX_SECRET_HOSTS_ENV);
    expect(note).toContain("连不了本机端口");
    expect(note).not.toContain("ghp_secretvalue");
    expect(note).not.toContain("am-secret");
  });
});

describe("sandboxEnv", () => {
  it("drops secret-named variables and keeps the rest", () => {
    const env = sandboxEnv({
      PATH: "/usr/bin", HOME: "/h", GH_TOKEN: "ghp_x", OPENAI_API_KEY: "sk", AM_API_KEY: "a", DB_PASSWORD: "p",
      PLC_AISH_TOKEN: "t", LANG: "C", UNSET: undefined,
    });
    expect(env.PATH).toBe("/usr/bin");
    expect(env.LANG).toBe("C");
    for (const name of ["GH_TOKEN", "OPENAI_API_KEY", "AM_API_KEY", "DB_PASSWORD", "PLC_AISH_TOKEN", "UNSET"]) {
      expect(env).not.toHaveProperty(name);
    }
    // 名字像、其实不是密钥的：当前目录、ssh-agent 的 socket（去掉它就用不了 ssh-agent）。
    expect(sandboxEnv({ PWD: "/w", SSH_AUTH_SOCK: "/tmp/agent.sock" })).toMatchObject({ PWD: "/w", SSH_AUTH_SOCK: "/tmp/agent.sock" });
    expect(sandboxSecrets({ PWD: "/w", SSH_AUTH_SOCK: "/tmp/agent.sock", OLDPWD: "/x" })).toEqual({ masked: [], withheld: [] });
    // 2026-10-28 起 home 能写：缓存回到用户终端里的位置，gh 用用户自己的配置。
    expect(env).not.toHaveProperty("npm_config_cache");
    expect(env).not.toHaveProperty("GH_CONFIG_DIR");
    expect(sandboxCacheEnv()).toEqual({});
  });
});

// 沙箱里 macOS 自带的 curl 没法去系统钥匙串里补根证书（2026-10-28：example.com 报 60）。从系统钥匙串导出一份给它们用。
describe.runIf(process.platform === "darwin")("sandboxTrustEnv", () => {
  it("points curl, Python, git and Node at the system roots, and keeps what the user set", async () => {
    const { readFileSync } = await import("node:fs");
    const { sandboxTrustBundle, sandboxTrustEnv } = await import("../src/sandbox-policy.js");
    const bundle = sandboxTrustBundle();
    expect(bundle).not.toBeNull();
    expect(readFileSync(bundle!, "utf8")).toContain("BEGIN CERTIFICATE");
    const env = sandboxTrustEnv({ CURL_CA_BUNDLE: "/mine.pem" });
    expect(env).toMatchObject({ SSL_CERT_FILE: bundle, REQUESTS_CA_BUNDLE: bundle, GIT_SSL_CAINFO: bundle, NODE_EXTRA_CA_CERTS: bundle });
    expect(env).not.toHaveProperty("CURL_CA_BUNDLE");
    expect(sandboxEnv({ PATH: "/usr/bin" }).SSL_CERT_FILE).toBe(bundle);
  });
});

// 2026-11-03：构建沙箱策略时，第一次见到的目录在 daemon 的主线程上同步跑 git（gitDirsOf，最多 5 秒）。现在先异步预热。
describe("sandboxPolicyAsync", () => {
  it("looks the git directories up in the background, so building the policy runs no git", async () => {
    const { execFileSync } = await import("node:child_process");
    const { realpathSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tempDir } = await import("../testing/index.js");
    const { gitDirsOf, sandboxPolicyAsync } = await import("../src/sandbox-policy.js");
    const repo = join(tempDir("plc-sandbox-git-"), "repo");
    execFileSync("git", ["init", "-q", repo]);
    const policy = await sandboxPolicyAsync({ role: "lead", writable: [repo], home: "/Users/someone", env: {} });
    const path = process.env.PATH;
    process.env.PATH = "";
    try {
      // git 找不到时还能拿到，说明用的是预热好的缓存，没有再同步跑 git。
      expect(gitDirsOf(repo)?.commonDir).toBe(join(realpathSync(repo), ".git"));
    } finally {
      process.env.PATH = path;
    }
    expect(policy.allowWrite).toContain(join(realpathSync(repo), ".git"));
  });
});

// 工单 #789：Linux 的边界和 macOS 的一样挡，另外挡 Linux 上会在沙箱外执行的地方。bubblewrap 不认写路径的通配，
// 所以 home 下各个仓库的 .git/hooks 和 .git/config 写成具体路径。
describe("the Linux boundary", () => {
  it("keeps every macOS entry and adds the Linux autostart, session and keyring paths", () => {
    const linux = sandboxDenyWriteHome("linux");
    for (const entry of SANDBOX_DENY_WRITE_HOME) expect(linux).toContain(entry);
    for (const entry of [".config/systemd/user", ".config/autostart", ".config/hypr", ".pam_environment", ".local/share/keyrings"]) {
      expect(linux).toContain(entry);
    }
    // macOS 的清单不变。
    expect(sandboxDenyWriteHome("darwin")).toEqual(SANDBOX_DENY_WRITE_HOME);
    for (const entry of SANDBOX_DENY_WRITE_HOME_LINUX) expect(sandboxDenyWriteHome("darwin")).not.toContain(entry);
    expect(deniedHomeWritesIn("cp x ~/.config/systemd/user/evil.service", "/home/alice", "linux")).toEqual(["~/.config/systemd/user"]);
    expect(deniedHomeWritesIn("cp x ~/.config/systemd/user/evil.service", "/home/alice", "darwin")).toEqual([]);
  });

  // daemon 在子进程里用 find 扫（warmHomeGitRepos），不占主线程：找到的仓库要和进程内的扫描一样。
  it("finds the same repositories with find as the in-process scan, in the same depth and skip limits", async () => {
    const home = realpathSync(tempDir("plc-linux-find-"));
    for (const repo of [
      "Workspace/app", ".local/share/omarchy", "node_modules/pkg", ".cache/x/repo", ".local/share/Trash/old",
      "a/b/c/d/e/f", "a/b/c/d/e/f/g", "Workspace/app/vendor/lib",
    ]) {
      mkdirSync(join(home, repo, ".git", "hooks"), { recursive: true });
    }
    const expected = scanHomeGitRepos(home);
    expect(expected).toEqual([join(home, ".local/share/omarchy"), join(home, "Workspace/app"), join(home, "Workspace/app/vendor/lib"), join(home, "a/b/c/d/e/f")]);
    const { stdout } = await promisify(execFile)("find", homeGitRepoFindArgs(home), { encoding: "utf8" });
    expect(reposFromFindOutput(stdout)).toEqual(expected);
    resetHomeGitRepoCacheForTests();
    await warmHomeGitRepos(home);
    const policy = sandboxPolicy({ role: "executor", writable: [], home, dataDir: join(home, ".local/share/bytezard-lead"), env: {}, platform: "linux" });
    for (const repo of expected) expect(policy.denyWrite).toContain(join(repo, ".git", "hooks"));
    resetHomeGitRepoCacheForTests();
  });

  it("turns the repositories in home into concrete hook and config paths, and drops glob entries", () => {
    // 策略里的路径是真实路径（macOS 上 /tmp 是 /private/tmp 的链接）。
    const home = realpathSync(tempDir("plc-linux-home-"));
    for (const repo of ["Workspace/app", ".local/share/omarchy", "node_modules/pkg", ".cache/x/repo"]) {
      mkdirSync(join(home, repo, ".git", "hooks"), { recursive: true });
    }
    resetHomeGitRepoCacheForTests();
    expect(scanHomeGitRepos(home)).toEqual([join(home, ".local/share/omarchy"), join(home, "Workspace/app")]);
    const policy = sandboxPolicy({ role: "executor", writable: [], home, dataDir: join(home, ".local/share/bytezard-lead"), env: {}, platform: "linux" });
    for (const repo of ["Workspace/app", ".local/share/omarchy"]) {
      expect(policy.denyWrite).toContain(join(home, repo, ".git", "hooks"));
      expect(policy.denyWrite).toContain(join(home, repo, ".git", "config"));
    }
    expect(policy.denyWrite.some((path) => path.includes("*"))).toBe(false);
    expect(policy.denyWrite).toContain(join(home, ".config/systemd/user"));
    expect(policy.denyWrite).toContain(join(home, ".zshrc"));
    expect(policy.denyWrite).toContain(join(home, ".local/share/bytezard-lead", "plc.db"));
    for (const entry of SANDBOX_DENY_READ_HOME_LINUX) expect(policy.denyRead).toContain(join(home, entry));
    expect(policy.denyRead).toContain(join(home, ".ssh/id_*"));
    expect(policy.denyRead).toContain(join(home, ".local/share/bytezard-lead", "connections.key"));
    resetHomeGitRepoCacheForTests();
  });
});

// 工单 #817：占位挂载点的锁目录。沙箱里的命令能写的话，它可以换掉锁文件，让别的进程删掉它正用着的占位文件。
describe("sandboxMountPointDir", () => {
  it("is the same for every process of the account, whatever HOME says", () => {
    expect(sandboxMountPointDir({})).toBe(sandboxMountPointDir({ HOME: "/home/alice/fake-home" }));
    expect(sandboxMountPointDir({})).toMatch(/\/\.cache\/plc\/sandbox-mount-points$/);
    expect(sandboxMountPointDir({ [SANDBOX_MOUNT_POINT_DIR_ENV]: "/tmp/plc-test-locks" })).toBe("/tmp/plc-test-locks");
  });

  it("is write-protected in the Linux sandbox only", () => {
    const home = realpathSync(tempDir("plc-mp-home-"));
    const dir = realpathSync(tempDir("plc-mp-locks-"));
    const saved = process.env[SANDBOX_MOUNT_POINT_DIR_ENV];
    process.env[SANDBOX_MOUNT_POINT_DIR_ENV] = dir;
    try {
      const input = { role: "executor" as const, writable: [], home, dataDir: join(home, ".plc"), env: {} };
      expect(sandboxPolicy({ ...input, platform: "linux" }).denyWrite).toContain(dir);
      expect(sandboxPolicy({ ...input, platform: "darwin" }).denyWrite).not.toContain(dir);
    } finally {
      if (saved === undefined) delete process.env[SANDBOX_MOUNT_POINT_DIR_ENV];
      else process.env[SANDBOX_MOUNT_POINT_DIR_ENV] = saved;
    }
  });
});

// 工单 #817：Linux 上占位一直留着。本来是目录的禁写路径要先建成空目录，不能让 sandbox-runtime 留成空文件
// （2026-12-21 PR #164 的 CI：~/.config/systemd/user、数据目录的 agent、backups）。
describe("folder-type denied paths on Linux", () => {
  it("lists the folder-type paths and the data dir, and leaves macOS-only entries out of the Linux deny list", () => {
    const home = realpathSync(tempDir("plc-dirs-home-"));
    const dataDir = join(home, ".local/share/bytezard-lead");
    const linux = sandboxPolicy({ role: "executor", writable: [], home, dataDir, env: {}, platform: "linux" });
    expect(linux.denyDirectories).toEqual(expect.arrayContaining([
      join(home, ".config/systemd/user"), join(home, ".ssh"), join(dataDir, "agent"), join(dataDir, "backups"), join(dataDir, "phone-access"), join(dataDir, "gateway-providers"),
    ]));
    expect(linux.hostWrittenDirs).toEqual([dataDir]);
    for (const entry of SANDBOX_DENY_WRITE_HOME_MACOS_ONLY) expect(linux.denyWrite).not.toContain(join(home, entry));
    // 目录型的条目都是禁写条目。
    for (const entry of SANDBOX_DENY_WRITE_HOME_DIRECTORIES) expect(linux.denyWrite).toContain(join(home, entry));
    // 其余条目两个平台都不能少（用户 2026-12-21：只有 macOS 才会执行的路径不进 Linux 的清单）。
    for (const entry of sandboxDenyWriteHome("linux")) {
      if (entry.includes("*") || SANDBOX_DENY_WRITE_HOME_MACOS_ONLY.includes(entry)) continue;
      expect(linux.denyWrite, entry).toContain(join(home, entry));
    }
    const mac = sandboxPolicy({ role: "executor", writable: [], home, dataDir, env: {}, platform: "darwin" });
    expect(mac.denyDirectories).toBeUndefined();
    for (const entry of SANDBOX_DENY_WRITE_HOME) expect(mac.denyWrite, entry).toContain(join(home, entry));
  });

  it("creates the absent ones inside the writable roots as folders, and nothing else", () => {
    const root = tempDir("plc-dirs-");
    const outside = tempDir("plc-dirs-outside-");
    const existing = join(root, ".ssh");
    mkdirSync(existing);
    const wanted = [join(root, ".config/systemd/user"), existing, join(outside, ".gnupg")];
    expect(ensureSandboxDirectories(wanted, [root])).toEqual([join(root, ".config/systemd/user")]);
    expect(statSync(join(root, ".config/systemd/user")).isDirectory()).toBe(true);
    expect(statSync(join(root, ".config/systemd/user")).mode & 0o777).toBe(0o700);
    expect(existsSync(join(outside, ".gnupg"))).toBe(false);
  });
});

describe("sandboxDependencyProblem", () => {
  const all = () => "/usr/bin/x";
  it("needs nothing on macOS", () => {
    expect(sandboxDependencyProblem("darwin", () => null)).toBeNull();
  });

  it("is satisfied on Linux when bwrap, socat and rg are on PATH", () => {
    expect(sandboxDependencyProblem("linux", all)).toBeNull();
    expect(LINUX_SANDBOX_COMMANDS.map((entry) => entry.command)).toEqual(["bwrap", "socat", "rg", "which"]);
  });

  // 2026-12-21 Arch CI：没有 which 时 sandbox-runtime 把 bwrap、socat、rg 都当成没装，执行者的命令一条都没跑。
  it("needs which, because sandbox-runtime looks the other commands up with it, and names the apt package", () => {
    const problem = sandboxDependencyProblem("linux", (command) => (command === "which" ? null : "/usr/bin/x"))!;
    expect(problem).toContain("which（which）");
    expect(problem).toContain("sudo pacman -S --needed which");
    expect(problem).toContain("sudo apt-get install -y debianutils");
  });

  it("names what is missing and how to install it, and says the command does not run outside the sandbox", () => {
    const problem = sandboxDependencyProblem("linux", (command) => (command === "bwrap" ? null : "/usr/bin/x"))!;
    expect(problem).toContain("bwrap（bubblewrap）");
    expect(problem).not.toContain("socat（");
    expect(problem).toContain("sudo apt-get install -y bubblewrap");
    expect(problem).toContain("sudo pacman -S --needed bubblewrap");
    expect(problem).toContain("不会在沙箱外跑");
  });
});
