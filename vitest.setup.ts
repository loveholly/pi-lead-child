// 根 vitest 配置的 setup 文件：每个测试文件结束时，检查它没有留下垫片、fake CLI 或 fake daemon，也没有留下 plc-* 临时目录。
// 起因：重启接管的测试每次全量运行都留下垫片和 fake CLI，三天里积累了 82 个孤儿进程，测试照样通过。
// 启动真实垫片的几个测试文件自己按测试目录检查每个用例（expectNoTestProcesses），检查失败时停止进程。
// 这里是兜底，覆盖所有测试文件，只报告，不停止进程。
//
// 认法（scriptProcesses）：node 运行的脚本是本 checkout 的垫片或某个 fake 脚本，这个测试文件开始时还不存在，
// 并且在本进程名下或者已经成了孤儿。再加上它们的子孙进程。
// 别的 vitest 或者源码模式的 daemon 正在看管的进程不算。这些进程也可能运行同样的脚本，所以这里不停止任何进程：
// 认错时，最坏的结果是一个测试文件误报失败。
//
// 第二个进程检查（testProcesses，2026-12-14）：命令行或程序文件指向这个文件新建的临时目录的进程，例如测试里 git fetch 拉起的
// `sh <临时目录>/fake-ssh.sh`。起因：这类假 ssh 等一个永远不会出现的 gate 文件，留在机器上跑了 31 天，上面的检查只认 node 脚本，
// 认不出它们。目录是这个文件自己用 mkdtemp 新建的，进程一定属于这个文件，所以检查失败时停止这些进程（连同它们领头的进程组）。
// 只看命令行，不用 lsof 查 cwd：每个测试文件结束时都跑，要快。
//
// 临时目录：测试用 tempDir（@pi-lead-child/core/testing）新建目录，这里在文件结束时删除。进程检查通过以后才删除：
// 测试启动的进程还在时，它们可能还在用这些目录，所以留下目录，以后的测试文件也不删除它们。
// 然后检查本进程在这个文件里新建的 plc-* 目录（watchTempDirs）都已经删除。没有删除时，这个文件失败。
// 这个检查只报告，不删除目录。2026-10-13 的 TMPDIR 里积累了约 149,000 个 plc-* 目录，共 167 GiB。
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll } from "vitest";
import { DEFAULT_GATEWAY_PORT } from "./apps/daemon/src/gateway-listen.js";
import { reserveTestPorts } from "./packages/core/testing/reserved-ports.js";
import {
  expectTempDirsRemoved, keepTempDirs, registeredTempDirs, removeTempDirs, tempDir, watchTempDirs,
} from "./packages/core/testing/temp-dirs.js";
import { expectProcessesGone, scriptProcesses, testProcesses, type TestProcess } from "./packages/runtime/testing/process-leaks.js";

const ROOT = fileURLToPath(new URL(".", import.meta.url));
const fakes = (dir: string) => readdirSync(join(ROOT, dir))
  .filter((name) => /^fake-.*\.ts$/.test(name))
  .map((name) => join(ROOT, dir, name));
const SCRIPTS = [
  join(ROOT, "packages/runtime/src/launcher-shim.mjs"),
  ...fakes("packages/runtime/testing"),
  ...fakes("apps/daemon/test"),
];

// 测试可能跑在一个 PLC 的 pi 执行器里，那时环境里有 daemon 设置的 PLC_SOL_PI_ENTRY。
// 测试里起的 Lead 和 pi 会话不能加载真实的 SoL-Pi，所以清掉它。需要它的测试（engine 的 sol-pi.test.ts）自己设置。
delete process.env.PLC_SOL_PI_ENTRY;
// 同理，用户在设置里停用的 runtime（PLC_DISABLED_RUNTIMES）会被 plc 的执行器继承。测试不能跟着用户的开关变：
// 设了 codex 以后，runtime-disabled.test.ts 有两条失败（2026-10-19 发布评审）。要它的测试自己用 vi.stubEnv 设置。
delete process.env.PLC_DISABLED_RUNTIMES;
// 停用的模型家族（PLC_DISABLED_MODEL_FAMILIES，工单 #647）也一样：用户停用了 GPT 时，选核查员、选型建议的测试会跟着变。
delete process.env.PLC_DISABLED_MODEL_FAMILIES;
// 测试里的后台删除用 utility 的 I/O 优先级（core 的 host-jobs.ts）。缺省的 taskpolicy -b 在机器忙的时候很慢：
// 并发跑测试文件时，一个后台删除拖过了测试文件的结束，文件结束时删临时目录的这一步超时（2026-11-09）。
// 要测缺省优先级的测试（core 的 host-jobs.test.ts）自己去掉它。
process.env.PLC_BACKGROUND_DELETE_IO ??= "utility";
// 执行者和核查员的临时目录（engine 的 coordinator/run-scratch.ts）缺省建在系统临时目录下。测试里每个文件用自己的
// 临时目录，文件结束时一起删掉（工单 #652）。
process.env.PLC_SCRATCH_BASE = tempDir("plc-scratch-base-");
// 每次执行自己的 $TMPDIR（core 的 run-temp.ts，工单 #809）缺省在 /tmp/plc-run-<uid> 下，和用户的 daemon 共用。测试里
// 每个文件用自己的目录，文件结束时删掉；清理扫描的测试也就碰不到用户的执行的目录。
process.env.PLC_RUN_TEMP_ROOT = tempDir("plc-run-temp-");
// 网关的缺省端口 47130 也是用户 App 里真实 daemon 的端口。测试进程监听它时，在绑定之前就失败（reserved-ports.ts）。
// 2026-11-05：daemon.test.ts 删除了 PLC_GATEWAY_PORT，它启动的 daemon 绑上了 127.0.0.1:47130，App 连到了测试 daemon 上。
reserveTestPorts([DEFAULT_GATEWAY_PORT], "it is the gateway port of the user's real daemon. "
  + "Keep PLC_GATEWAY_PORT=0 from vitest.config.ts, or pass gatewayPort: 0 to startDaemon.");

const key = (target: TestProcess) => `${target.pid} ${target.command}`;
let existing = new Set<string>();

// 测试文件在收集阶段（模块顶层）就可能新建目录，那时 beforeAll 还没有运行，所以在这里就开始记录。
const tempDirs = watchTempDirs();

beforeAll(() => {
  existing = new Set(scriptProcesses(SCRIPTS).map(key));
});

afterAll(async () => {
  const failures: string[] = [];
  // 先查属于本文件临时目录的进程：它们一定是本文件的，查出来就停止，所以之后照常删除目录。
  const dirs = [...new Set([...registeredTempDirs(), ...tempDirs.created()])];
  try {
    await expectProcessesGone(() => testProcesses(dirs, { cwd: false }), {
      owner: "this test file (processes in its temp folders)", kill: true, timeoutMs: 3_000,
    });
  } catch (error) {
    failures.push((error as Error).message);
  }
  let scriptsLeft = false;
  try {
    await expectProcessesGone(
      () => scriptProcesses(SCRIPTS).filter((target) => !existing.has(key(target))),
      { owner: "this test file", kill: false },
    );
  } catch (error) {
    scriptsLeft = true;
    failures.push((error as Error).message);
  }
  const kept = scriptsLeft ? keepTempDirs() : [];
  if (!scriptsLeft) removeTempDirs();
  try {
    expectTempDirsRemoved(tempDirs, { owner: "this test file", kept });
  } catch (error) {
    failures.push((error as Error).message);
  } finally {
    tempDirs.stop();
  }
  if (failures.length) throw new Error(failures.join("\n\n"));
});
