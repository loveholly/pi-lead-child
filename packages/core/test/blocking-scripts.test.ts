// 等待外部信号的假命令（testing/blocking-scripts.ts）的退出条件。
// 回归（2026-12-14）：假 ssh 写的是 `while [ ! -f gate ]; do sleep 0.05; done`。测试目录先被删掉时 gate 永远不出现，
// 它永远不退出，留在机器上跑了 31 天。现在等待有最长时间，目录不在了立刻退出。
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ABANDONED_EXIT_CODE, shQuote, shWaitForFile, tempDir } from "../testing/index.js";

const children: ChildProcess[] = [];

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
});

function runSh(script: string): ChildProcess {
  const child = spawn("sh", ["-c", script], { stdio: "ignore" });
  children.push(child);
  return child;
}

function runNode(args: string[]): ChildProcess {
  const child = spawn(process.execPath, args, { stdio: "ignore" });
  children.push(child);
  return child;
}

// 进程在 withinMs 内的退出码；到时还没退出时是 "still running"。
function exitWithin(child: ChildProcess, withinMs: number): Promise<number | string | null> {
  return new Promise((done) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      done(child.exitCode ?? child.signalCode);
      return;
    }
    const timer = setTimeout(() => done("still running"), withinMs);
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      done(code ?? signal);
    });
  });
}

describe("a fake command that waits for a gate file", () => {
  it("goes on with the script as soon as the gate file appears", async () => {
    const dir = tempDir("plc-wait-gate-");
    const gate = join(dir, "gate");
    const after = join(dir, "after");
    const child = runSh(`${shWaitForFile(gate)}\ntouch ${shQuote(after)}`);
    expect(await exitWithin(child, 300)).toBe("still running");
    writeFileSync(gate, "");
    expect(await exitWithin(child, 5_000)).toBe(0);
    expect(existsSync(after)).toBe(true);
  });

  it("exits at once when the test folder is deleted, where the old loop waits forever", async () => {
    const dir = tempDir("plc-wait-gone-");
    const gate = join(dir, "gate");
    const after = join(tempDir("plc-wait-gone-mark-"), "after");
    const child = runSh(`${shWaitForFile(gate)}\ntouch ${shQuote(after)}`);
    // 旧写法，作对照：目录删掉以后它一直在循环。
    const old = runSh(`while [ ! -f ${shQuote(gate)} ]; do sleep 0.05; done`);
    expect(await exitWithin(child, 300)).toBe("still running");

    rmSync(dir, { recursive: true, force: true });
    expect(await exitWithin(child, 2_000)).toBe(ABANDONED_EXIT_CODE);
    expect(existsSync(after)).toBe(false);
    expect(await exitWithin(old, 500)).toBe("still running");
  });

  it("watches the folder it is told to watch", async () => {
    const dir = tempDir("plc-wait-watch-");
    const watched = join(dir, "work");
    mkdirSync(watched);
    const child = runSh(shWaitForFile(join(dir, "gate"), { watchDir: watched }));
    expect(await exitWithin(child, 300)).toBe("still running");
    rmSync(watched, { recursive: true });
    expect(await exitWithin(child, 2_000)).toBe(ABANDONED_EXIT_CODE);
  });

  it("gives up after the longest wait: exits, or goes on when asked to", async () => {
    const dir = tempDir("plc-wait-timeout-");
    const after = join(dir, "after");
    const exits = runSh(`${shWaitForFile(join(dir, "never"), { timeoutSeconds: 1 })}\ntouch ${shQuote(after)}`);
    const goesOn = runSh(`${shWaitForFile(join(dir, "never"), { timeoutSeconds: 1, onTimeout: "continue" })}\necho on > ${shQuote(after)}-2`);
    expect(await exitWithin(exits, 5_000)).toBe(ABANDONED_EXIT_CODE);
    expect(existsSync(after)).toBe(false);
    expect(await exitWithin(goesOn, 5_000)).toBe(0);
    expect(readFileSync(`${after}-2`, "utf8")).toBe("on\n");
  });

  it("quotes paths, so a quote or a space in a path stays part of the path", async () => {
    const dir = tempDir("plc-wait-quote-");
    const odd = join(dir, "it's here $(touch nope)");
    mkdirSync(odd);
    const gate = join(odd, "gate");
    const child = runSh(shWaitForFile(gate));
    writeFileSync(gate, "");
    expect(await exitWithin(child, 5_000)).toBe(0);
    expect(existsSync(join(process.cwd(), "nope"))).toBe(false);
    expect(shQuote("a'b")).toBe(`'a'\\''b'`);
  });

  it("refuses a longest wait that is not a whole number of seconds from 1 to 3600", () => {
    expect(() => shWaitForFile("/x/gate", { timeoutSeconds: 0 })).toThrow(/1 to 3600/);
    expect(() => shWaitForFile("/x/gate", { timeoutSeconds: 1.5 })).toThrow(/1 to 3600/);
  });
});

describe("a fake CLI written in node", () => {
  const helper = new URL("../testing/blocking-scripts.ts", import.meta.url).pathname;

  function fakeCli(dir: string, timeoutMs: number): ChildProcess {
    const script = join(dir, "fake-cli.ts");
    writeFileSync(script, [
      `import { exitWhenAbandoned } from ${JSON.stringify(helper)};`,
      `exitWhenAbandoned({ watchDir: ${JSON.stringify(dir)}, timeoutMs: ${timeoutMs}, intervalMs: 50 });`,
      "setInterval(() => {}, 1_000);",
      "",
    ].join("\n"));
    return runNode(["--import", "tsx", script]);
  }

  it("exits when its folder is deleted", async () => {
    const dir = tempDir("plc-wait-node-gone-");
    const child = fakeCli(dir, 60_000);
    expect(await exitWithin(child, 1_500)).toBe("still running");
    rmSync(dir, { recursive: true, force: true });
    expect(await exitWithin(child, 3_000)).toBe(ABANDONED_EXIT_CODE);
  });

  it("exits after its longest life", async () => {
    const dir = tempDir("plc-wait-node-timeout-");
    const child = fakeCli(dir, 300);
    expect(await exitWithin(child, 8_000)).toBe(ABANDONED_EXIT_CODE);
  });

  it("exits after its longest life when it watches no folder", async () => {
    const script = join(tempDir("plc-wait-node-life-"), "fake-cli.ts");
    writeFileSync(script, [
      `import { exitWhenAbandoned } from ${JSON.stringify(helper)};`,
      "exitWhenAbandoned({ timeoutMs: 300 });",
      "setInterval(() => {}, 1_000);",
      "",
    ].join("\n"));
    expect(await exitWithin(runNode(["--import", "tsx", script]), 8_000)).toBe(ABANDONED_EXIT_CODE);
  });
});
