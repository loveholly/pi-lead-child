// 工单 #809：Claude Code 的临时文件在这次执行的临时目录下。2026-12-21 用 Claude Code 2.1.340 实测（本机假的 Messages API
// 让模型跑一条前台、一条后台的 Bash，CLAUDE_CODE_TMPDIR 指到一个目录）：后台输出在
// <CLAUDE_CODE_TMPDIR 的真实路径>/claude-501/<工作目录的真实路径，非字母数字换成 ->/<会话号>/tasks/<id>.output。
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { claudeAdapter } from "../src/index.js";

describe("the temp files of a Claude Code run", () => {
  it("are under the run's own temp dir, in claude-<uid>, with the task outputs by the real workdir", () => {
    const base = realpathSync(tempDir("plc-claude-temp-"));
    const tempDirOfRun = join(base, "run", "809-1234");
    const workdir = join(base, "work.example.com");
    mkdirSync(workdir);
    const files = claudeAdapter.tempFiles!({ workdir, sessionId: "f6173dca", tempDir: tempDirOfRun });
    const tmpdir = `${tempDirOfRun}/claude-${process.getuid!()}`;
    expect(files).toEqual({
      tmpdir,
      tasks: `${tmpdir}/${workdir.replace(/[^A-Za-z0-9]/g, "-")}/f6173dca/tasks/`,
    });
  });

  it("has no task outputs without a session", () => {
    const files = claudeAdapter.tempFiles!({ workdir: "/repo", sessionId: null, tempDir: "/tmp/plc-run-501/abcd1234/1-2" });
    expect(files).toEqual({ tmpdir: `/tmp/plc-run-501/abcd1234/1-2/claude-${process.getuid!()}`, tasks: null });
  });
});
