// 启动一个 fake CLI，不停止它。setup 文件的进程检查失败，tempDir 新建的目录不删除，因为进程可能还在用它。
// fake-pi 读 stdin，stdin 开着时不退出。测试进程退出后 stdin 关闭，fake-pi 跟着退出。
// 目录不放进命令行：setup 文件按命令行认临时目录里的进程，认出来就停止（见 stuck.fixture.ts），这里要的是只按脚本认出的情况。
// cwd 必须是仓库根：`--import tsx` 按 cwd 找 tsx，cwd 是临时目录时 fake-pi 一启动就退出，检查什么都查不到（2026-12-14 CI）。
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "vitest";
import { tempDir } from "../../../testing/temp-dirs.js";

const ROOT = fileURLToPath(new URL("../../../../..", import.meta.url));
const FAKE_PI = join(ROOT, "packages/runtime/testing/fake-pi.ts");

it("starts a fake CLI and does not stop it", () => {
  const dir = tempDir("plc-temp-dirs-busy-");
  const child = spawn(process.execPath, ["--import", "tsx", FAKE_PI, "--mode", "rpc"], {
    cwd: ROOT, stdio: ["pipe", "ignore", "ignore"],
  });
  writeFileSync(join(process.env.PLC_TEMP_DIRS_FIXTURE_OUT!, "busy.json"), JSON.stringify({ dir, pid: child.pid }));
});
