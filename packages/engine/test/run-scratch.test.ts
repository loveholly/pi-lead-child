// 工单 #652：执行者和核查员在 worktree 之外的临时目录。
import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";

import { ensureRunScratchDir, runScratchDir, scratchPromptSection } from "../src/coordinator/run-scratch.js";

describe("run scratch directories", () => {
  it("gives the executor one directory per ticket and each review its own directory", () => {
    const base = tempDir("plc-run-scratch-");
    expect(runScratchDir({ itemId: 7, runId: 1, role: "executor" }, base)).toBe(join(base, "plc-scratch", "ticket-7", "executor"));
    expect(runScratchDir({ itemId: 7, runId: 2, role: "executor" }, base)).toBe(join(base, "plc-scratch", "ticket-7", "executor"));
    expect(runScratchDir({ itemId: 7, runId: 3, role: "reviewer" }, base)).toBe(join(base, "plc-scratch", "ticket-7", "review-3"));
  });

  it("creates the directory, and returns null instead of failing the run when it cannot", () => {
    const base = tempDir("plc-run-scratch-");
    const dir = ensureRunScratchDir({ itemId: 1, runId: 1, role: "reviewer" }, base);
    expect(dir && existsSync(dir)).toBe(true);
    expect(ensureRunScratchDir({ itemId: 1, runId: 1, role: "reviewer" }, "/dev/null/nowhere")).toBeNull();
  });

  it("tells both roles to keep temporary files out of the workspace", () => {
    const executor = scratchPromptSection("/tmp/plc-scratch/ticket-1/executor", "executor");
    const reviewer = scratchPromptSection("/tmp/plc-scratch/ticket-1/review-2", "reviewer");
    for (const text of [executor, reviewer]) {
      expect(text).toContain("outside the workspace");
      expect(text).toContain("Do not create temporary files in the workspace, also not in a .scratch/ directory there");
    }
    expect(reviewer).toContain("/tmp/plc-scratch/ticket-1/review-2");
    expect(reviewer).toContain("attach_review_evidence");
  });
});
