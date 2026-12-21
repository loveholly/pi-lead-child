// The Linux end-to-end check's fake model (scripts/linux/e2e/fake-model.mjs). The executor also has the review_verdict
// tool, so the role must come from the prompt: on 2026-12-21 the fake model answered the executor as a reviewer and the
// minimal task ended blocked with no proof file.
import { describe, expect, it } from "vitest";
// @ts-expect-error The script is plain JavaScript with no type declarations.
import { isReviewer, nextTurn } from "../e2e/fake-model.mjs";

const tools = [{ type: "function", function: { name: "bash" } }, { type: "function", function: { name: "review_verdict" } }];
const executor = { tools, messages: [{ role: "system", content: "你是工单 #1（最小任务）的执行 agent。" }, { role: "user", content: "开始" }] };
const reviewer = { tools, messages: [{ role: "system", content: "你是工单 #1（最小任务）的独立审查 agent。执行 child 声称任务已完成。" }, { role: "user", content: "核查" }] };

describe("the fake model of the Linux end-to-end check", () => {
  it("answers an executor that also has review_verdict as an executor: bash first, then ticket_update", () => {
    expect(isReviewer(executor)).toBe(false);
    expect(nextTurn(executor).tool).toBe("bash");
    expect(nextTurn({ ...executor, messages: [...executor.messages, { role: "tool", content: "written on Linux in the sandbox" }] }).tool)
      .toBe("ticket_update");
  });

  it("does not move the ticket to review when bash did not write the proof file", () => {
    const turn = nextTurn({ ...executor, messages: [...executor.messages, { role: "tool", content: "bwrap: setting up uid map: Permission denied" }] });
    expect(turn.tool).toBeUndefined();
    expect(turn.text).toContain("Permission denied");
  });

  it("answers a reviewer, named in the prompt, with review_verdict pass", () => {
    expect(isReviewer(reviewer)).toBe(true);
    expect(nextTurn(reviewer)).toMatchObject({ tool: "review_verdict", args: { verdict: "pass" } });
  });
});
