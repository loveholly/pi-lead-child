// 启动一个 fake CLI，不停止它。setup 文件的进程检查失败，tempDir 新建的目录不删除，因为进程可能还在用它。
// fake-pi 读 stdin，stdin 开着时不退出。测试进程退出后 stdin 关闭，fake-pi 跟着退出。
// 目录不放进命令行：setup 文件按命令行认临时目录里的进程，认出来就停止（见 stuck.fixture.ts），这里要的是只按脚本认出的情况。
// cwd 必须是仓库根：`--import tsx` 按 cwd 找 tsx，cwd 是临时目录时 fake-pi 一启动就退出，检查什么都查不到（2026-12-14 CI）。
//
// 先让 fake-pi 跑一次就退出（工单 #809，2026-12-21 CI）：tsx 的编译缓存（$TMPDIR/tsx-<uid>）里没有 fake-pi 和它引用的文件时，
// tsx 起一个 `esbuild --service` 子进程现编，它和 fake-pi 一起留下，setup 文件报的就是 2 个进程。缓存热不热原来取决于
// 同一批里别的测试文件有没有先跑过 fake-pi；执行有了自己的 $TMPDIR 以后，经 runItem 跑的 fake-pi 不再往共享缓存里写，
// 这里就拿到了冷缓存。跑这一次把缓存写好，留下的只有 fake-pi 自己，和别的测试文件无关。
import { spawn, spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { it } from "vitest";
import { tempDir } from "../../../testing/temp-dirs.js";

const ROOT = fileURLToPath(new URL("../../../../..", import.meta.url));
const FAKE_PI = join(ROOT, "packages/runtime/testing/fake-pi.ts");
const ARGS = ["--import", "tsx", FAKE_PI, "--mode", "rpc"];

it("starts a fake CLI and does not stop it", () => {
  const dir = tempDir("plc-temp-dirs-busy-");
  // stdin 是空的：fake-pi 读到结尾就退出。
  spawnSync(process.execPath, ARGS, { cwd: ROOT, input: "", stdio: ["pipe", "ignore", "ignore"], timeout: 30_000 });
  const child = spawn(process.execPath, ARGS, { cwd: ROOT, stdio: ["pipe", "ignore", "ignore"] });
  writeFileSync(join(process.env.PLC_TEMP_DIRS_FIXTURE_OUT!, "busy.json"), JSON.stringify({ dir, pid: child.pid }));
});
