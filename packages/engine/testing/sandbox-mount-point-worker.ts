// 测试用的子进程（工单 #817）：几个进程同时用占位挂载点的锁，或者同时起真的沙箱。用 node --import=tsx 起。
//   hold <锁目录>：拿共享锁，打印 held，等标准输入关掉再放掉。
//   run <工作目录> <命令数> <同时跑几条> <命令>：用真的沙箱跑命令（工作目录也当 home），每条结果打印一行 JSON，
//     最后一行是这个进程重跑过几次（{"retries": n}）。
//   锁目录由环境变量 PLC_SANDBOX_MOUNT_POINT_DIR 给出，同一次测试的进程用同一个。
import { join } from "node:path";
import { sandboxPolicy } from "@pi-lead-child/core";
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
  const [cwd, count, parallel, command] = args as [string, string, string, string];
  const ops = sandboxedBashOperations(() => sandboxPolicy({
    role: "executor", writable: [cwd], env: {}, home: cwd, dataDir: join(cwd, ".plc-data"),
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
} else {
  process.stderr.write(`unknown mode: ${mode}\n`);
  process.exit(2);
}
