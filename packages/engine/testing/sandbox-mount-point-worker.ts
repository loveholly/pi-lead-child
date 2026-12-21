// 测试用的子进程（工单 #817）：几个进程同时用占位挂载点的锁，或者同时起真的沙箱。用 node --import=tsx 起。
//   hold <锁目录>：拿共享锁，打印 held，等标准输入关掉再放掉。
//   run <工作目录> <命令数> <同时跑几条> <命令>：用真的沙箱跑命令（工作目录也当 home），每条结果打印一行 JSON，
//     最后一行是这个进程重跑过几次（{"retries": n}）。
//     第 5 个参数可以另给 home（缺省时 home 就是工作目录）。
//   external <工作目录> <home> <命令数> <命令>：模拟不拿 plc 这把锁的程序（例如 Claude Code 执行者自带的 sandbox-runtime）：
//     直接用 sandbox-runtime 的 SandboxManager，每条命令后照它自己的规则 cleanupAfterCommand（会删它自己建的占位文件）。
//     每条结果打印一行 JSON。
//   锁目录由环境变量 PLC_SANDBOX_MOUNT_POINT_DIR 给出，同一次测试的进程用同一个。
import { spawn } from "node:child_process";
import { join } from "node:path";
import { sandboxEnv, sandboxPolicy, sandboxRuntimeConfig } from "@pi-lead-child/core";
import { bwrapSetupRetryCount, sandboxedBashOperations } from "../src/sandbox/bash.js";
import { acquireMountPointLease } from "../src/sandbox/mount-points.js";

const [mode, ...args] = process.argv.slice(2);

if (mode === "hold") {
  const lease = await acquireMountPointLease(args[0]!);
  process.stdout.write("held\n");
  process.stdin.resume();
  process.stdin.on("end", () => {
    lease.release([]);
    process.exit(0);
  });
} else if (mode === "run") {
  const [cwd, count, parallel, command, home = cwd] = args as [string, string, string, string, string?];
  const ops = sandboxedBashOperations(() => sandboxPolicy({
    role: "executor", writable: [cwd], env: {}, home, dataDir: join(home, ".plc-data"),
  }));
  let next = 0;
  const total = Number(count);
  const lane = async () => {
    while (next < total) {
      next += 1;
      let output = "";
      try {
        const result = await ops.exec(command, cwd, { onData: (data) => { output += data.toString(); }, timeout: 60 });
        process.stdout.write(`${JSON.stringify({ exitCode: result.exitCode, output: output.trim() })}\n`);
      } catch (error) {
        process.stdout.write(`${JSON.stringify({ error: error instanceof Error ? error.message : String(error), output: output.trim() })}\n`);
      }
    }
  };
  await Promise.all(Array.from({ length: Number(parallel) }, lane));
  // 重跑了几次：plc 自己的进程之间应该一次也不用重跑。
  process.stdout.write(`${JSON.stringify({ retries: bwrapSetupRetryCount() })}\n`);
  process.exit(0);
} else if (mode === "external") {
  const [cwd, home, count, command] = args as [string, string, string, string];
  const { SandboxManager } = await import("@anthropic-ai/sandbox-runtime");
  const policy = sandboxPolicy({ role: "executor", writable: [cwd], env: {}, home, dataDir: join(home, ".plc-data") });
  const config = sandboxRuntimeConfig(policy);
  await SandboxManager.initialize(config as Parameters<typeof SandboxManager.initialize>[0], async () => true);
  for (let i = 0; i < Number(count); i += 1) {
    let output = "";
    try {
      const wrapped = await SandboxManager.wrapWithSandboxArgv(command, "/bin/bash", { filesystem: config.filesystem } as never, undefined, cwd);
      const exitCode = await new Promise<number | null>((done, fail) => {
        const child = spawn(wrapped.argv[0]!, wrapped.argv.slice(1), { cwd, stdio: ["ignore", "pipe", "pipe"], env: sandboxEnv(process.env) });
        child.stdout.on("data", (data: Buffer) => { output += data.toString(); });
        child.stderr.on("data", (data: Buffer) => { output += data.toString(); });
        child.on("error", fail);
        child.on("close", (code) => done(code));
      });
      // sandbox-runtime 自己的规则：本进程没有别的沙箱时，删掉它这次建的占位文件。
      SandboxManager.cleanupAfterCommand();
      process.stdout.write(`${JSON.stringify({ exitCode, output: output.trim() })}\n`);
    } catch (error) {
      process.stdout.write(`${JSON.stringify({ error: error instanceof Error ? error.message : String(error), output: output.trim() })}\n`);
    }
  }
  await SandboxManager.reset();
  process.exit(0);
} else {
  process.stderr.write(`unknown mode: ${mode}\n`);
  process.exit(2);
}
