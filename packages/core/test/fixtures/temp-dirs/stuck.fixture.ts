// 旧写法的假 ssh：在 tempDir 新建的目录里等一个永远不会出现的 gate 文件，测试不停止它（2026-12-14 的事故）。
// setup 文件按命令行认出这个属于临时目录的进程：文件失败，列出进程并停止它，目录照常删除。
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "vitest";
import { tempDir } from "../../../testing/temp-dirs.js";

it("starts a fake ssh that waits for a gate nobody writes", () => {
  const dir = tempDir("plc-temp-dirs-stuck-");
  const fake = join(dir, "fake-ssh.sh");
  writeFileSync(fake, `while [ ! -f '${join(dir, "gate")}' ]; do sleep 0.05; done\n`);
  const child = spawn("sh", [fake], { stdio: "ignore" });
  writeFileSync(join(process.env.PLC_TEMP_DIRS_FIXTURE_OUT!, "stuck.json"), JSON.stringify({ dir, pid: child.pid }));
});
