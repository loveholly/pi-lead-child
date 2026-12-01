// 消息里指向一件活的链接（工单 #613，work-links.ts）：只看主机和路径的结构。
import { describe, expect, it } from "vitest";
import { workLinksOf } from "../src/index.js";

describe("work links in a message", () => {
  it("finds pull requests, merge requests, issues and tickets, also inside rich-text wrappers", () => {
    expect(workLinksOf("<https://github.com/acme/x/pull/225|acme/x#225> vibeproxy 我把它去掉了")).toEqual([
      { kind: "pull_request", ref: "github.com/acme/x/pull/225" },
    ]);
    expect(workLinksOf("看下 [这个](https://gitlab.example.com/team/sub/proj/-/merge_requests/3/diffs?tab=1)。")).toEqual([
      { kind: "pull_request", ref: "gitlab.example.com/team/sub/proj/-/merge_requests/3" },
    ]);
    // 入站把 Slack 的 <url|文字> 转写成「文字（url）」。
    expect(workLinksOf("acme/x#225（https://github.com/acme/x/pull/225） 我把它去掉了")).toEqual([
      { kind: "pull_request", ref: "github.com/acme/x/pull/225" },
    ]);
    expect(workLinksOf("https://github.com/acme/x/issues/12, https://jira.example.com/browse/PROJ-123.")).toEqual([
      { kind: "issue", ref: "github.com/acme/x/issues/12" },
      { kind: "issue", ref: "jira.example.com/browse/PROJ-123" },
    ]);
  });

  it("ignores other links and repeats", () => {
    expect(workLinksOf("https://github.com/acme/x https://example.com/pull/1 https://github.com/acme/x/pulls")).toEqual([]);
    expect(workLinksOf("https://github.com/acme/x/pull/1 https://github.com/acme/x/pull/1/files")).toHaveLength(1);
    expect(workLinksOf("https://github.com/acme/x/pull/1#discussion https://github.com/acme/x/pull/1")).toHaveLength(1);
    expect(workLinksOf("今天食堂的面不错")).toEqual([]);
  });
});
