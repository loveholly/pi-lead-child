// Ticket #602: release-android failed twice on v1.16.3 because Gradle could not resolve the plugin
// org.gradle.toolchains.foojay-resolver-convention 1.0.0. React Native's gradle-plugin (an included build of the
// generated android/settings.gradle) applies it, and only the Gradle Plugin Portal has it. Every release started
// with an empty Gradle home, so one flaky answer from the portal stopped the release.
// The workflow now caches Gradle's downloads (saved on master, read by releases) and retries a failed download.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse } from "yaml";

const ROOT = join(import.meta.dirname, "..", "..", "..");
const SOURCE = readFileSync(join(ROOT, ".github", "workflows", "release-android.yml"), "utf8");

interface Step { name?: string; uses?: string; run?: string; if?: string; with?: Record<string, string> }
const workflow = parse(SOURCE) as { on: Record<string, any>; jobs: { build: { env: Record<string, string>; steps: Step[] } } };
const job = workflow.jobs.build;
const step = (name: string) => {
  const found = job.steps.find((entry) => entry.name === name);
  if (!found) throw new Error(`no step named ${name}`);
  return found;
};
const position = (name: string) => job.steps.indexOf(step(name));

describe("release-android Gradle downloads", () => {
  it("restores the Gradle download cache, keyed on the lockfile, before Gradle runs", () => {
    const cache = step("Restore the Gradle download cache");
    expect(cache.uses).toMatch(/^actions\/cache@[0-9a-f]{40}$/);
    expect(cache.if).toBeUndefined();
    expect(cache.with!.key).toBe("android-gradle-${{ runner.os }}-${{ hashFiles('package-lock.json') }}");
    expect(cache.with!["restore-keys"]).toBe("android-gradle-${{ runner.os }}-");
    expect(position("Restore the Gradle download cache")).toBeLessThan(position("Build the signed APK"));
  });

  it("caches only downloads, never the gradle.properties that holds the signing passwords", () => {
    const paths = step("Restore the Gradle download cache").with!.path!.trim().split("\n");
    expect(paths).toEqual([
      "~/.gradle/caches/modules-2",
      "~/.gradle/wrapper/dists",
      "!~/.gradle/caches/modules-2/*.lock",
      "!~/.gradle/caches/modules-2/gc.properties",
    ]);
    expect(step("Prepare the signing key").run).toContain('"$HOME/.gradle/gradle.properties"');
    const remove = step("Remove the signing key");
    expect(remove.if).toBe("always()");
    expect(remove.run).toBe('rm -rf "$RUNNER_TEMP/signing" "$HOME/.gradle/gradle.properties"');
  });

  // A cache saved on a tag is not visible to the next tag. Master runs save the cache that releases read.
  it("also builds on master when the App's dependencies change, as a check without signing", () => {
    expect(workflow.on.push).toEqual({ branches: ["master"], paths: workflow.on.pull_request.paths });
    expect(job.env.RELEASE).toBe("${{ github.event_name == 'release' || github.event_name == 'workflow_dispatch' }}");
    for (const name of ["Check that the signing secrets are set", "Prepare the signing key", "Verify the signature", "Upload to the release"]) {
      expect(step(name).if, name).toBe("env.RELEASE == 'true'");
    }
  });
});

describe("release-android Gradle retry", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  // Runs the build step with a fake ./gradlew that prints outputs[n] and exits with codes[n] on call n.
  function build(outputs: string[], codes: number[]) {
    const dir = mkdtempSync(join(tmpdir(), "release-android-"));
    dirs.push(dir);
    const bin = join(dir, "bin");
    const calls = join(dir, "calls");
    const sleeps = join(dir, "sleeps");
    execFileSync("mkdir", [bin]);
    outputs.forEach((text, index) => writeFileSync(join(dir, `out-${index + 1}`), text));
    writeFileSync(join(dir, "gradlew"), [
      "#!/bin/bash",
      `n=$(( $(wc -l < "${calls}" 2>/dev/null || echo 0) + 1 ))`,
      `echo "$*" >> "${calls}"`,
      `cat "${dir}/out-$n"`,
      `codes=(${codes.join(" ")})`,
      'exit "${codes[$((n - 1))]}"',
    ].join("\n"));
    writeFileSync(join(bin, "sleep"), `#!/bin/bash\necho "$1" >> "${sleeps}"\n`);
    chmodSync(join(dir, "gradlew"), 0o755);
    chmodSync(join(bin, "sleep"), 0o755);
    let ok = true;
    try {
      // GitHub runs `run:` scripts with bash -e -o pipefail.
      execFileSync("bash", ["-e", "-o", "pipefail", "-c", step("Build the signed APK").run!], {
        cwd: dir,
        env: { PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`, RUNNER_TEMP: dir, JAVA_HOME_17_X64: "/opt/jdk17" },
        stdio: "pipe",
      });
    } catch {
      ok = false;
    }
    const lines = (file: string) => { try { return readFileSync(file, "utf8").trim().split("\n"); } catch { return []; } };
    return { ok, calls: lines(calls), sleeps: lines(sleeps) };
  }

  const pluginNotFound = "Plugin [id: 'org.gradle.toolchains.foojay-resolver-convention', version: '1.0.0'] was not found in any of the following sources:\n";
  const compileError = "e: file:///app/src/Main.kt:3:1 Unresolved reference 'foo'.\nCompilation error. See log for more details\n";

  it("tries again after the plugin portal answered not found, and refreshes the cached answer", () => {
    const result = build([pluginNotFound, "BUILD SUCCESSFUL\n"], [1, 0]);
    expect(result.ok).toBe(true);
    expect(result.calls).toEqual([
      "assembleRelease --no-daemon -PreactNativeArchitectures=arm64-v8a,armeabi-v7a",
      "assembleRelease --no-daemon -PreactNativeArchitectures=arm64-v8a,armeabi-v7a --refresh-dependencies",
    ]);
    expect(result.sleeps).toEqual(["60"]);
  });

  it("gives up after three failed downloads", () => {
    const result = build([pluginNotFound, "Could not GET 'https://plugins.gradle.org/m2/x.pom'. Received status code 503\n", "java.net.SocketTimeoutException: Read timed out\n"], [1, 1, 1]);
    expect(result.ok).toBe(false);
    expect(result.calls).toHaveLength(3);
    expect(result.sleeps).toEqual(["60", "180"]);
  });

  it("does not try again after a compile error", () => {
    const result = build([compileError], [1]);
    expect(result.ok).toBe(false);
    expect(result.calls).toHaveLength(1);
    expect(result.sleeps).toEqual([]);
  });

  it("runs Gradle once when the build works", () => {
    const result = build(["BUILD SUCCESSFUL\n"], [0]);
    expect(result).toEqual({ ok: true, calls: ["assembleRelease --no-daemon -PreactNativeArchitectures=arm64-v8a,armeabi-v7a"], sleeps: [] });
  });
});
