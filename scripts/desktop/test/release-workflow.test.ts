// 发版 workflow 的结构（设计文档 docs/desktop/macos-desktop-design.md 第 8.1 节、P0-5 的验收）：
// 只有一个 arm64 job；冒烟测试在上传之前，失败就不上传；能用 workflow_dispatch 重跑并覆盖附件；
// 不读 secret；第三方 action 固定到 commit SHA；contents: write 只给发版上传附件的地方。
// release-linux 发版时把 Linux 运行包挂到同一个 release 上：只有它的 publish job 有写权限，PR 上不发版。
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

const ROOT = join(import.meta.dirname, "..", "..", "..");
const WORKFLOWS = join(ROOT, ".github", "workflows");
const SOURCE = readFileSync(join(WORKFLOWS, "release-macos.yml"), "utf8");

interface Step { name?: string; uses?: string; run?: string; if?: string; env?: Record<string, string>; with?: Record<string, unknown>; "working-directory"?: string; "continue-on-error"?: unknown }
interface Job { "runs-on": string; strategy?: unknown; permissions?: unknown; steps: Step[]; env: Record<string, string>; "continue-on-error"?: unknown; if?: string }
const workflow = parse(SOURCE) as { on: Record<string, any>; permissions: unknown; concurrency: Record<string, unknown>; jobs: Record<string, Job> };
const job = workflow.jobs.build!;
const stepIndex = (pattern: RegExp) => job.steps.findIndex((step) => pattern.test(step.run ?? ""));

describe("release-macos workflow", () => {
  it("runs when a release is published, and again by hand with a tag", () => {
    expect(workflow.on.release).toEqual({ types: ["published"] });
    expect(workflow.on.workflow_dispatch.inputs.tag).toMatchObject({ required: true, type: "string" });
    expect(Object.keys(workflow.on).sort()).toEqual(["release", "workflow_dispatch"]);
    expect(job.env.TAG).toBe("${{ github.event.release.tag_name || inputs.tag }}");
    expect(workflow.concurrency).toMatchObject({ "cancel-in-progress": false });
  });

  it("has one arm64 job on macos-15 and no build matrix", () => {
    expect(Object.keys(workflow.jobs)).toEqual(["build"]);
    expect(job["runs-on"]).toBe("macos-15");
    expect(job.strategy).toBeUndefined();
    expect(SOURCE).not.toMatch(/matrix|x64|universal|macos-13|intel/i);
  });

  it("smoke-tests the runtime bundle before it builds or uploads anything, and stops on any failure", () => {
    const pack = stepIndex(/scripts\/desktop\/pack-runtime\.ts --arch arm64 /);
    const smoke = stepIndex(/scripts\/desktop\/smoke-runtime\.ts out\/runtime$/);
    const dmg = stepIndex(/npm run dist -- --mac dmg --arm64 --publish never/);
    const addDmg = stepIndex(/scripts\/desktop\/add-dmg\.ts --manifest out\/manifest\.json --dmg "out\/desktop\/bytezard-lead-\$\{VERSION\}-arm64\.dmg"$/);
    const upload = stepIndex(/^gh release upload /);
    expect(pack).toBeGreaterThan(-1);
    expect(smoke).toBeGreaterThan(pack);
    expect(dmg).toBeGreaterThan(smoke);
    // App 的一键更新按 manifest 里的 dmg 下载和校验：先记进 manifest，再上传。
    expect(addDmg).toBeGreaterThan(dmg);
    expect(upload).toBeGreaterThan(addDmg);
    expect(upload).toBe(job.steps.length - 1);
    // GitHub 缺省在一步失败后跳过后面的步骤。if: always()、continue-on-error 都会让失败的冒烟之后照样上传。
    for (const step of job.steps) {
      expect(step.if, step.name).toBeUndefined();
      expect(step["continue-on-error"], step.name).toBeUndefined();
    }
    expect(job["continue-on-error"]).toBeUndefined();
    expect(job.if).toBeUndefined();
  });

  it("uploads the dmg, the runtime archive, the source maps and manifest.json, replacing old copies", () => {
    const upload = job.steps.at(-1)!.run!;
    expect(upload).toContain('"out/desktop/bytezard-lead-${VERSION}-arm64.dmg"');
    expect(upload).toContain('"out/bytezard-lead-runtime-${VERSION}-arm64.tar.gz"');
    // 源码映射不进运行包，单独作为附件（设计第 7.5.7 节）。
    expect(upload).toContain('"out/bytezard-lead-sourcemaps-${VERSION}-arm64.tar.gz"');
    expect(upload).toContain("out/manifest.json");
    expect(upload).toContain("--clobber");
    expect(upload).toContain('--repo "$GITHUB_REPOSITORY"');
    expect(job.steps.at(-1)!.env).toEqual({ GH_TOKEN: "${{ github.token }}" });
  });

  it("gives the App and the runtime bundle the version of the tag", () => {
    const version = job.steps.find((step) => step.run?.startsWith("npm version "))!;
    expect(version.run).toBe('npm version "$VERSION" --no-git-tag-version --allow-same-version');
    expect(version["working-directory"]).toBe("desktop");
    expect(job.steps[stepIndex(/pack-runtime/)]!.run).toContain('--version "$VERSION" --repository "$GITHUB_REPOSITORY"');
    const setupNode = job.steps.find((step) => step.uses?.startsWith("actions/setup-node@"))!;
    expect(setupNode.with).toEqual({ "node-version-file": "desktop/node-version" });
    expect(job.env.CSC_IDENTITY_AUTO_DISCOVERY).toBe("false");
  });

  // 关于窗口显示「版本 1.1.0 (202611050930)」：构建号是 UTC 的年月日时分，进 CFBundleVersion 和 App 的 buildInfo。
  it("gives the App a UTC build number and the commit", () => {
    expect(job.steps[0]!.run).toContain('echo "BUILD=$(date -u +%Y%m%d%H%M)" >> "$GITHUB_ENV"');
    const record = job.steps.find((step) => step.run?.startsWith("npm pkg set "))!;
    expect(record.run).toBe('npm pkg set "buildInfo.build=$BUILD" "buildInfo.commit=$GITHUB_SHA"');
    expect(record["working-directory"]).toBe("desktop");
    expect(job.steps.indexOf(record)).toBeLessThan(stepIndex(/npm run dist /));
    expect(job.steps[stepIndex(/npm run dist /)]!.run).toContain('"-c.buildVersion=$BUILD"');
  });

  // Ticket #541: the only secrets are the App's signing certificate, and only the dmg step gets them.
  it("reads only the signing certificate, only where it signs, and pins every action to a commit SHA", () => {
    expect([...new Set([...SOURCE.matchAll(/secrets\.(\w+)/g)].map((match) => match[1]))]).toEqual(["BYTEZARD_CODESIGN_P12_BASE64", "BYTEZARD_CODESIGN_PASSWORD"]);
    const withSecrets = job.steps.filter((step) => JSON.stringify(step).includes("secrets."));
    // The runtime's bin/lead-agent and the App are both signed with the release certificate.
    expect(withSecrets.map((step) => step.name)).toEqual(["Pack the runtime bundle", "Build the dmg"]);
    for (const step of withSecrets) expect((step as { env?: Record<string, string> }).env).toMatchObject({ BYTEZARD_REQUIRE_CODESIGN: "1" });
    const uses = job.steps.flatMap((step) => (step.uses ? [step.uses] : []));
    expect(uses.length).toBeGreaterThan(0);
    for (const action of uses) expect(action).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
    const checkout = job.steps.find((step) => step.uses?.startsWith("actions/checkout@"))!;
    expect(checkout.with).toEqual({ ref: "refs/tags/${{ env.TAG }}", "persist-credentials": false });
  });

  it("never puts the tag or other event text into a shell script with ${{ }}", () => {
    for (const step of job.steps) expect(step.run ?? "", step.name).not.toContain("${{");
  });

  // The Android release workflow attaches the APK to the release, so it needs the same permission (19380a1).
  // release-linux uploads the Linux bundles, but only its publish job may write (checked in the release-linux tests).
  it("shares write permission only with the Android release workflow and the Linux publish job, and all ask only for contents: write", () => {
    expect(workflow.permissions).toEqual({ contents: "write" });
    expect(job.permissions).toBeUndefined();
    for (const file of readdirSync(WORKFLOWS).filter((name) => /\.ya?ml$/.test(name) && name !== "release-macos.yml")) {
      const other = parse(readFileSync(join(WORKFLOWS, file), "utf8")) as { permissions?: unknown; jobs?: Record<string, { permissions?: unknown }> };
      const jobGrants = Object.values(other.jobs ?? {}).map((entry) => entry.permissions);
      if (file === "release-android.yml") {
        expect(other.permissions, file).toEqual({ contents: "write" });
        for (const grant of jobGrants) expect(grant, file).toBeUndefined();
        continue;
      }
      if (file === "release-linux.yml") {
        expect(other.permissions, file).toEqual({ contents: "read" });
        for (const [name, entry] of Object.entries(other.jobs ?? {})) {
          if (name === "publish") expect(entry.permissions, file).toEqual({ contents: "write" });
          else expect(JSON.stringify(entry.permissions ?? {}), `${file} ${name}`).not.toContain("write");
        }
        continue;
      }
      for (const grant of [other.permissions, ...jobGrants]) {
        // 没写 permissions 时用仓库缺省（只读），写了就不能有 write。
        expect(grant, file).not.toBe("write-all");
        expect(JSON.stringify(grant ?? {}), file).not.toContain("write");
      }
    }
  });
});

describe("release-macos tag check", () => {
  const script = job.steps[0]!.run!;
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  function check(tag: string): { ok: boolean; env: string } {
    const dir = mkdtempSync(join(tmpdir(), "release-tag-"));
    dirs.push(dir);
    const envFile = join(dir, "github-env");
    try {
      execFileSync("bash", ["-e", "-c", script], { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", TAG: tag, GITHUB_ENV: envFile }, stdio: "pipe" });
    } catch {
      return { ok: false, env: "" };
    }
    return { ok: true, env: readFileSync(envFile, "utf8") };
  }

  it("turns a version tag into VERSION without the leading v, and adds a UTC build number", () => {
    expect(check("v1.3.0")).toMatchObject({ ok: true, env: expect.stringMatching(/^VERSION=1\.3\.0\nBUILD=\d{12}\n$/) });
    expect(check("1.3.0-rc.1")).toMatchObject({ ok: true, env: expect.stringMatching(/^VERSION=1\.3\.0-rc\.1\nBUILD=\d{12}\n$/) });
  });

  it("stops on a tag that is not a version, before any other step runs", () => {
    for (const tag of ["", "latest", "v1.3", "v1.3.0;touch x", "v1.3.0\nVERSION=9.9.9", "../v1.3.0"]) {
      expect(check(tag).ok, JSON.stringify(tag)).toBe(false);
    }
    expect(job.steps[0]!.name).toBe("Check the tag");
  });
});

const LINUX_SOURCE = readFileSync(join(WORKFLOWS, "release-linux.yml"), "utf8");
const linux = parse(LINUX_SOURCE) as { on: Record<string, any>; permissions: unknown; concurrency: Record<string, unknown>; jobs: Record<string, Job & { needs?: string[] }> };
const publish = linux.jobs.publish!;
const uploadStep = publish.steps.find((step) => step.name === "Upload to the release")!;

describe("release-linux workflow", () => {
  it("packages on pull requests, by hand, and when a release is published", () => {
    expect(Object.keys(linux.on).sort()).toEqual(["pull_request", "release", "workflow_dispatch"]);
    expect(linux.on.release).toEqual({ types: ["published"] });
    expect(linux.on.workflow_dispatch.inputs.tag).toMatchObject({ required: false, type: "string" });
    expect(linux.jobs.package!.env.TAG).toBe("${{ github.event.release.tag_name || inputs.tag }}");
    expect(publish.env.TAG).toBe("${{ github.event.release.tag_name || inputs.tag }}");
  });

  // A new push to a PR cancels the old run; a release run is never cancelled halfway through its upload.
  it("cancels only pull request runs, and keeps one group per release tag", () => {
    expect(linux.concurrency["cancel-in-progress"]).toBe("${{ github.event_name == 'pull_request' }}");
    expect(linux.concurrency.group).toContain("github.event.release.tag_name");
  });

  it("gives write permission only to the publish job, which runs only for a release tag", () => {
    expect(linux.permissions).toEqual({ contents: "read" });
    const writers = Object.entries(linux.jobs).filter(([, entry]) => JSON.stringify(entry.permissions ?? {}).includes("write")).map(([name]) => name);
    expect(writers).toEqual(["publish"]);
    expect(publish.permissions).toEqual({ contents: "write" });
    expect(publish.if).toBe("${{ github.event_name == 'release' || (github.event_name == 'workflow_dispatch' && inputs.tag != '') }}");
    expect(publish.if).not.toContain("pull_request");
    // No other step in the workflow uploads or creates a release.
    for (const [name, entry] of Object.entries(linux.jobs)) {
      if (name === "publish") continue;
      for (const step of entry.steps) expect(step.run ?? "", `${name}: ${step.name}`).not.toMatch(/gh release|GH_TOKEN|github\.token/);
    }
  });

  it("uploads only after both bundles are packed and both install tests passed", () => {
    expect([...(publish.needs ?? [])].sort()).toEqual(["install-arch", "install-ubuntu", "package"]);
    for (const step of publish.steps) {
      expect(step.if, step.name).toBeUndefined();
      expect(step["continue-on-error"], step.name).toBeUndefined();
    }
    expect(publish["continue-on-error"]).toBeUndefined();
    expect(publish.steps.at(-1)).toBe(uploadStep);
    expect(uploadStep.env).toEqual({ GH_TOKEN: "${{ github.token }}" });
    const fetched = publish.steps.filter((step) => step.uses?.startsWith("actions/download-artifact@")).map((step) => step.with);
    expect(fetched).toEqual([{ name: "linux-x64", path: "dist-linux/x64" }, { name: "linux-arm64", path: "dist-linux/arm64" }]);
  });

  it("pins every action to a commit SHA and never puts event text into a shell script with ${{ }}", () => {
    for (const [name, entry] of Object.entries(linux.jobs)) {
      for (const step of entry.steps) {
        if (step.uses) expect(step.uses, `${name}: ${step.name}`).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
        expect(step.run ?? "", `${name}: ${step.name}`).not.toContain("${{");
      }
    }
    expect([...LINUX_SOURCE.matchAll(/secrets\.(\w+)/g)]).toEqual([]);
  });

  it("does not share an asset name with the macOS or the Android release", () => {
    const linuxNames = [...uploadStep.run!.matchAll(/dist-linux\/(?:x64|arm64)\/([^"]+)"/g)].map((match) => match[1]!);
    expect(linuxNames).toHaveLength(8);
    for (const name of linuxNames) expect(name).toMatch(/linux/);
    expect(SOURCE).not.toMatch(/linux/);
  });
});

// 工单 #810：Linux 的桌面端和 macOS 用同一份壳（desktop/），每个架构打一个 tar.gz，记进 manifest，启动冒烟以后才收进产物。
describe("release-linux desktop app", () => {
  const pkg = linux.jobs.package!;
  const at = (pattern: RegExp) => pkg.steps.findIndex((step) => pattern.test(step.run ?? ""));

  it("builds the desktop app from the macOS shell for each architecture and records it in the manifest", () => {
    const build = pkg.steps.find((step) => step.name === "Build the desktop app")!;
    expect(build["working-directory"]).toBe("desktop");
    expect(build.run).toBe('npm run dist -- --linux tar.gz "--$ARCH" --publish never');
    const add = at(/scripts\/desktop\/add-linux-desktop\.ts --manifest "out\/manifest-linux-\$\{ARCH\}\.json" --desktop "out\/desktop\/bytezard-lead-desktop-\$\{VERSION\}-linux-\$\{ARCH\}\.tar\.gz"$/);
    const smoke = at(/desktop-smoke\.sh "\$program" "\$RUNNER_TEMP\/desktop-smoke" install_page/);
    const collect = pkg.steps.findIndex((step) => step.name === "Collect the installable files");
    expect(pkg.steps.indexOf(build)).toBeGreaterThan(at(/smoke-runtime\.ts/));
    expect(add).toBeGreaterThan(pkg.steps.indexOf(build));
    expect(smoke).toBeGreaterThan(add);
    expect(collect).toBeGreaterThan(smoke);
    expect(pkg.steps[collect]!.run).toContain('cp "out/desktop/bytezard-lead-desktop-${VERSION}-linux-${ARCH}.tar.gz" dist-linux/');
  });

  it("opens the app from its menu entry on Ubuntu, where it starts the stopped service, and removes the entry on uninstall", () => {
    const ubuntu = linux.jobs["install-ubuntu"]!;
    const names = ubuntu.steps.map((step) => step.name);
    const open = ubuntu.steps.find((step) => step.name === "The desktop app starts the stopped service and opens the gateway (xvfb)")!;
    expect(open.run).toContain("systemctl --user stop bytezard-lead.service");
    expect(open.run).toContain("desktop-smoke.sh \"$program\" \"$RUNNER_TEMP/evidence/desktop\" gateway");
    expect(open.run).toMatch(/systemctl --user is-active bytezard-lead\.service/);
    expect(names.indexOf("The app menu has Bytezard Lead")).toBeLessThan(names.indexOf(open.name));
    const uninstall = ubuntu.steps.find((step) => step.name === "Uninstall removes the app menu entry and the desktop app")!;
    expect(uninstall.run).toContain("test ! -e ~/.local/share/applications/bytezard-lead.desktop");
  });

  // 返工（PR #159）：Ubuntu 的安装和桌面冒烟在两个架构上都跑；升级带着 manifest 和桌面包，桌面端也要换到新版本。
  it("installs and opens the app on x64 and arm64, and upgrades and rolls back the desktop app with the service", () => {
    const ubuntu = linux.jobs["install-ubuntu"]! as Job & { strategy: { matrix: { include: Array<{ arch: string; runner: string }> } } };
    expect(ubuntu.strategy.matrix.include).toEqual([{ arch: "x64", runner: "ubuntu-24.04" }, { arch: "arm64", runner: "ubuntu-24.04-arm" }]);
    expect(ubuntu["runs-on"]).toBe("${{ matrix.runner }}");
    expect(JSON.stringify(ubuntu.steps)).not.toMatch(/linux-x64/);
    const upgrade = ubuntu.steps.find((step) => step.name?.startsWith("Upgrade the service and the desktop app"))!;
    expect(upgrade.run).toContain("scripts/linux/e2e/repack-desktop.sh");
    expect(upgrade.run).toContain('--manifest "$RUNNER_TEMP/upgrade/manifest-linux-$ARCH.json"');
    expect(upgrade.run).toContain('test "$desktop_after" = "versions/0.0.2-ci.upgrade"');
    const rollback = ubuntu.steps.find((step) => step.name === "A version that does not start is rolled back")!;
    expect(rollback.run).toContain('test "$(readlink ~/.local/share/bytezard-lead/desktop/current)" = "versions/0.0.2-ci.upgrade"');
  });

  it("tries npm ci three times, so one dropped download does not fail the release", () => {
    const installs = pkg.steps.filter((step) => /npm ci/.test(step.run ?? ""));
    expect(installs).toHaveLength(2);
    for (const step of installs) {
      expect(step.run, step.name).toMatch(/for attempt in 1 2 3; do\n\s+npm ci && break/);
    }
  });
});

describe("release-linux upload step", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  // Runs the step with a fake gh on PATH. view: what `gh release view` does. Returns the exit code and the gh calls.
  function upload(view: { code: number; output: string }): { code: number; calls: string[]; stdout: string } {
    const dir = mkdtempSync(join(tmpdir(), "release-linux-"));
    dirs.push(dir);
    const log = join(dir, "gh-calls");
    writeFileSync(join(dir, "gh"), `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$GH_LOG"
if [ "$1 $2" = "release view" ]; then printf '%s\\n' "$VIEW_OUTPUT"; exit "$VIEW_CODE"; fi
exit 0
`);
    chmodSync(join(dir, "gh"), 0o755);
    const result = spawnSync("bash", ["-eo", "pipefail", "-c", uploadStep.run!], {
      env: { PATH: `${dir}:${process.env.PATH ?? "/usr/bin:/bin"}`, TAG: "v1.20.0", VERSION: "1.20.0", GITHUB_REPOSITORY: "acme/x", GH_LOG: log, VIEW_CODE: String(view.code), VIEW_OUTPUT: view.output },
      encoding: "utf8",
    });
    let calls: string[] = [];
    try { calls = readFileSync(log, "utf8").trim().split("\n"); } catch { /* gh was not called */ }
    return { code: result.status ?? -1, calls, stdout: result.stdout };
  }

  it("uploads the eight Linux files to an existing release and replaces old copies", () => {
    const result = upload({ code: 0, output: '{"tagName":"v1.20.0"}' });
    expect(result.code).toBe(0);
    expect(result.calls).toHaveLength(2);
    expect(result.calls[1]).toBe([
      "release upload v1.20.0",
      "dist-linux/x64/bytezard-lead-runtime-1.20.0-linux-x64.tar.gz",
      "dist-linux/x64/manifest-linux-x64.json",
      "dist-linux/arm64/bytezard-lead-runtime-1.20.0-linux-arm64.tar.gz",
      "dist-linux/arm64/manifest-linux-arm64.json",
      "dist-linux/x64/bytezard-lead-desktop-1.20.0-linux-x64.tar.gz",
      "dist-linux/arm64/bytezard-lead-desktop-1.20.0-linux-arm64.tar.gz",
      "dist-linux/x64/install-linux.sh",
      "dist-linux/x64/verify-linux-host.sh",
      "--clobber --repo acme/x",
    ].join(" "));
  });

  // The owner publishes the release; its release event runs the upload again. The workflow never creates one.
  it("ends with a warning and uploads nothing when the tag has no release yet", () => {
    const result = upload({ code: 1, output: "release not found" });
    expect(result.code).toBe(0);
    expect(result.calls).toEqual(["release view v1.20.0 --repo acme/x --json tagName"]);
    expect(result.stdout).toContain("::warning title=No release for v1.20.0::");
    expect(uploadStep.run).not.toMatch(/gh release create/);
  });

  it("fails on any other error from gh", () => {
    const result = upload({ code: 1, output: "HTTP 401: Bad credentials" });
    expect(result.code).toBe(1);
    expect(result.calls).toHaveLength(1);
  });
});
