// 根 vitest 配置的 globalSetup：整次运行开始和结束时，找没人要的测试进程（abandonedTestProcesses）。
// 它们的程序文件在一个已经删掉的 plc-* 临时目录里，例如等 gate 文件的 `sh <临时目录>/fake-ssh.sh`。
// 起因（2026-12-14）：机器上有 5 个这样的假 ssh，父进程是 git fetch，最久的跑了 31 天，每秒起 20 个 sleep。
// 每个测试文件结束时的检查（vitest.setup.ts）管不到这种情况：测试被中断、worker 被杀掉时，那个检查根本没有运行。
//
// - 开始时：停止以前的运行留下的这类进程，在输出里列出来。不让这次运行失败：它们不是这次运行留下的。
// - 结束时：还有这类进程，就停止它们，并让这次运行失败，列出进程。同一台机器上另一个 checkout 同时在跑测试时，
//   列出的进程也可能是那边留下的，报告里写明这一点。
// 进程的目录已经删掉，没有谁还会用到它们，所以两处都直接停止。
import { abandonedTestProcesses, killTestProcesses, type TestProcess } from "./packages/runtime/testing/process-leaks.js";

function describe(processes: readonly TestProcess[]): string {
  return processes.map((target) => `  pid=${target.pid} ppid=${target.ppid} pgid=${target.pgid}\n    ${target.command.slice(0, 240)}`).join("\n");
}

// 刚删掉目录的进程（例如测试收尾时先删目录、再等进程退出）通常一两秒内自己退出。先等一会儿，再认定它们没人要。
async function settled(timeoutMs: number): Promise<TestProcess[]> {
  const deadline = Date.now() + timeoutMs;
  let left = abandonedTestProcesses();
  while (left.length && Date.now() < deadline) {
    await new Promise((done) => setTimeout(done, 200));
    left = abandonedTestProcesses();
  }
  return left;
}

export default async function setup(): Promise<() => Promise<void>> {
  const before = await settled(1_000);
  if (before.length) {
    killTestProcesses(before);
    console.warn([
      `Stopped ${before.length} test process(es) that an earlier test run left behind; their temp folders are gone:`,
      describe(before),
    ].join("\n"));
  }
  return async () => {
    const left = await settled(5_000);
    if (!left.length) return;
    killTestProcesses(left);
    throw new Error([
      `${left.length} test process(es) are still running from temp folders that are already deleted; they are now killed.`,
      "A fake command in a test waited for a signal that never came. Build its wait with shWaitForFile or exitWhenAbandoned "
        + "from @pi-lead-child/core/testing. (If another checkout ran tests at the same time, the processes may be from there.)",
      describe(left),
    ].join("\n"));
  };
}
