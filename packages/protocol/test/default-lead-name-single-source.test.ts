// 缺省 Lead 名只在一处定义（工单 #813，2026-12-21）：packages/protocol/src/lead-profile.ts 的 DEFAULT_LEAD_NAME。
// 用户说缺省名只是当初随手取的名字，别处都不该写死它：
//   - 需要缺省名的产品代码（包括桌面壳 desktop/src/lead-name.ts）引用这个常量；
//   - 断言缺省名行为的测试引用常量，只是拿来当某个名字的测试数据用编造的名字；
//   - 文档、设计稿和示例写成指向常量的说明，或者用占位名。
// 这个检查在根测试里（CI 的 root-tests）跑：用 git grep --cached 在 git 的暂存区里找常量的值（不分大小写），
// 除了定义它的那一行，别处出现就失败。检查本身也不写这个值，只读常量，所以以后改缺省名时检查跟着走。
// 只查暂存区、不查工作区：有的测试跑的时候会改写仓库里的文件（例如 apps/daemon/test/ticket72-rework-exhausted-runtime.test.ts
// 重写 artifacts/ 里的留档），CI 里它和这个检查在同一片里跑，查工作区会查到测试刚写出来的内容。暂存区就是要提交的内容；
// 本地新文件 git add 以后才会被查到。
// 如果以后把缺省名改成一个常用词（比如 Lead），这里会报一大片：那时改成找旧的字面量。
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEFAULT_LEAD_NAME } from "../src/lead-profile.ts";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SOURCE = "packages/protocol/src/lead-profile.ts";
const DEFINITION = `export const DEFAULT_LEAD_NAME = ${JSON.stringify(DEFAULT_LEAD_NAME)};`;

/** 仓库里出现缺省名的每一行，格式是「路径:行号:内容」。 */
function occurrences(): string[] {
  try {
    const output = execFileSync(
      "git",
      ["grep", "--cached", "-n", "-I", "-i", "-F", "-e", DEFAULT_LEAD_NAME],
      { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    return output.split("\n").filter(Boolean);
  } catch (error) {
    // git grep 什么都没找到时退出码是 1。
    if ((error as { status?: number }).status === 1) return [];
    throw error;
  }
}

describe("the default Lead name", () => {
  it("is defined once, in lead-profile.ts, and written nowhere else in the repository", () => {
    const lines = occurrences();
    const definitions = lines.filter((line) => line.startsWith(`${SOURCE}:`) && line.endsWith(`:${DEFINITION}`));
    expect(definitions, "DEFAULT_LEAD_NAME is no longer defined in lead-profile.ts in the expected form").toHaveLength(1);
    const elsewhere = lines.filter((line) => !definitions.includes(line)).map((line) => line.slice(0, 200));
    expect(
      elsewhere,
      "Reference DEFAULT_LEAD_NAME instead of writing its value. Tests that need some Lead name use a made-up name.",
    ).toEqual([]);
  });
});
