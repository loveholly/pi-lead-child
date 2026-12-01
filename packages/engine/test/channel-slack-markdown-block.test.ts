// 工单 #609：Lead 发到 Slack 的 Markdown 里有表格时，表格被放进代码块，显示成一行行「|」。mrkdwn 画不了表格这类结构，
// 这时正文改用 Slack 的 markdown block（https://docs.slack.dev/reference/block-kit/blocks/markdown-block），text 仍是 mrkdwn。
// 另外「**📊 过去 24 小时**（P75）」换成的「*📊 过去 24 小时*（P75）」在 Slack 里显示成字面的 *：标记外侧紧挨着全角字符。
import { describe, expect, it } from "vitest";
import {
  createSlackChannelAdapter, markdownNeedsSlackMarkdownBlock, SLACK_MARKDOWN_BLOCK_MAX, slackDisclosureBlocks, slackMarkdownBody,
  slackMrkdwnFromMarkdown, slackOutgoing, type ChannelAdapterContext,
} from "../src/index.js";
import { FakeSlack } from "../testing/index.js";

const ZWSP = "​";
const BYLINE = "Fairy (Assistant) · auto-reply for Ethan";
// 改写过的真实日报：表格、粗体以 emoji 开头、后面紧跟全角括号。
const REPORT = [
  "**日报 · 11-30** · [完整报告](https://report.example.com/a/1)",
  "",
  "📊 **过去 24 小时**（P75）",
  "",
  "| 入口 | LCP | INP |",
  "| --- | --- | --- |",
  "| 直接打开 | 🟡 3155 ms | 🟢 `200 ms` |",
  "| **iframe** | 🟢 2568 ms | 🟢 140 ms |",
].join("\n");
const PLAIN = "查到了：见 `src/retry.ts`， **重点** 在第二段 (*a*)。\n- 第一项\n- 第二项";

function setup() {
  const slack = new FakeSlack({ users: { U0ETHAN: { name: "Ethan" } } });
  const adapter = createSlackChannelAdapter({ api: slack.api });
  const context: ChannelAdapterContext = { credential: slack.credential, log: () => {} };
  return { slack, adapter, context };
}

describe("which Markdown needs a Slack markdown block", () => {
  it("finds structures mrkdwn cannot express: tables and task lists, not inside code blocks", () => {
    expect(markdownNeedsSlackMarkdownBlock(REPORT)).toBe("table");
    expect(markdownNeedsSlackMarkdownBlock("待办：\n- [ ] 改配置\n- [x] 发版")).toBe("task list");
    expect(markdownNeedsSlackMarkdownBlock("|a|b|\n|-|:-:|\n|1|2|")).toBe("table");
    expect(markdownNeedsSlackMarkdownBlock("```\n| a | b |\n| --- | --- |\n```")).toBeNull();
    // 只是一行带竖线的字，没有分隔线：不是表格。
    expect(markdownNeedsSlackMarkdownBlock("| 不是表格 |")).toBeNull();
    expect(markdownNeedsSlackMarkdownBlock(PLAIN)).toBeNull();
  });

  it("falls back to mrkdwn above the 12,000-character limit", () => {
    const long = `${REPORT}\n${"字".repeat(SLACK_MARKDOWN_BLOCK_MAX)}`;
    expect(slackMarkdownBody(long)).toBeNull();
    expect(slackOutgoing(long, { byline: BYLINE, body: long }).parts).not.toHaveProperty("markdown");
    expect(slackMarkdownBody(REPORT)).toBe(REPORT);
  });

  it("drops links to App objects from the markdown, as mrkdwn does", () => {
    expect(slackMarkdownBody("见 [Ethan 的私信](plc:card/134)\n\n| a |\n| - |\n| 1 |")).toBe("见 Ethan 的私信\n\n| a |\n| - |\n| 1 |");
  });
});

describe("bold that starts with an emoji", () => {
  it("puts a zero-width space outside the markers when a non-ASCII character touches them", () => {
    expect(slackMrkdwnFromMarkdown("**📊 过去 24 小时**（P75）")).toBe(`*📊 过去 24 小时*${ZWSP}（P75）`);
    expect(slackMrkdwnFromMarkdown("结果：**✅ 通过**完成")).toBe(`结果：${ZWSP}*✅ 通过*${ZWSP}完成`);
    expect(slackMrkdwnFromMarkdown("## **📊 标题**")).toBe("*📊 标题*");
    expect(slackMrkdwnFromMarkdown("- **✅ 通过**　3 项")).toBe(`• *✅ 通过*${ZWSP}　3 项`);
    expect(slackMrkdwnFromMarkdown("中文*斜体*中文 ~~删~~😀")).toBe(`中文${ZWSP}_斜体_${ZWSP}中文 ~删~${ZWSP}😀`);
  });

  it("leaves bold next to spaces, line ends and ASCII punctuation as before", () => {
    expect(slackMrkdwnFromMarkdown("**📊 标题** 后面")).toBe("*📊 标题* 后面");
    expect(slackMrkdwnFromMarkdown("**粗体** 和 *斜体*，(**a**)")).toBe(`*粗体* 和 _斜体_${ZWSP}，(*a*)`);
    expect(slackMrkdwnFromMarkdown("行内 `**不动**` 的代码")).toBe("行内 `**不动**` 的代码");
  });
});

describe("the Slack payload", () => {
  it("sends a message with a table as a markdown block, with mrkdwn text as the fallback", async () => {
    const { slack, adapter, context } = setup();
    await adapter.send({
      action: "reply", objectKey: "slack:D0ETHAN:main", target: { channel: "D0ETHAN" }, text: `${BYLINE}\n${REPORT}`,
      parts: { byline: BYLINE, body: REPORT },
    }, { idempotencyKey: "reply:table" }, context);
    const message = slack.sent("D0ETHAN").at(-1)!;
    expect(message.blocks).toEqual([
      { type: "context", elements: [{ type: "mrkdwn", text: BYLINE }] },
      { type: "markdown", text: REPORT },
    ]);
    expect(message.text).toBe(`${BYLINE}\n${slackMrkdwnFromMarkdown(REPORT)}`);
    expect(message.text).toContain("```");
  });

  it("replies in a thread with the markdown block too", async () => {
    const { slack, adapter, context } = setup();
    const root = await adapter.send({
      action: "reply", objectKey: "slack:D0ETHAN:main", target: { channel: "D0ETHAN" }, text: "根", parts: { byline: BYLINE, body: "根" },
    }, { idempotencyKey: "reply:root" }, context);
    await adapter.send({
      action: "reply", objectKey: "slack:D0ETHAN:main", target: { channel: "D0ETHAN", thread_ts: root.remoteRef.ts }, text: REPORT,
      parts: { byline: BYLINE, body: REPORT },
    }, { idempotencyKey: "reply:thread" }, context);
    const reply = slack.sent("D0ETHAN").at(-1)!;
    expect(reply.thread_ts).toBe(root.remoteRef.ts);
    expect(reply.blocks?.at(-1)).toEqual({ type: "markdown", text: REPORT });
  });

  it("edits a message into a markdown block, and back into a section", async () => {
    const { slack, adapter, context } = setup();
    const notice = await adapter.send({
      action: "reply", objectKey: "slack:D0ETHAN:main", target: { channel: "D0ETHAN" }, text: `${BYLINE}`, parts: { byline: BYLINE, body: null },
    }, { idempotencyKey: "handling:1" }, context);
    await adapter.send({
      action: "edit", objectKey: "slack:D0ETHAN:main", target: notice.remoteRef, text: REPORT, parts: { byline: BYLINE, body: REPORT },
    }, { idempotencyKey: "reply:1" }, context);
    const find = () => slack.sent("D0ETHAN").find((candidate) => candidate.ts === notice.remoteRef.ts)!;
    expect(find().blocks?.at(-1)).toEqual({ type: "markdown", text: REPORT });
    await adapter.send({
      action: "edit", objectKey: "slack:D0ETHAN:main", target: notice.remoteRef, text: PLAIN, parts: { byline: BYLINE, body: PLAIN },
    }, { idempotencyKey: "reply:2" }, context);
    expect(find().blocks?.at(-1)).toEqual({ type: "section", text: { type: "mrkdwn", text: slackMrkdwnFromMarkdown(PLAIN) } });
  });

  it("sends a message without such structures exactly as before: mrkdwn sections, no markdown block", async () => {
    const { slack, adapter, context } = setup();
    await adapter.send({
      action: "reply", objectKey: "slack:D0ETHAN:main", target: { channel: "D0ETHAN" }, text: PLAIN, parts: { byline: BYLINE, body: PLAIN },
    }, { idempotencyKey: "reply:plain" }, context);
    const mrkdwn = slackMrkdwnFromMarkdown(PLAIN);
    expect(mrkdwn).toBe("查到了：见 `src/retry.ts`， *重点* 在第二段 (_a_)。\n• 第一项\n• 第二项");
    const message = slack.sent("D0ETHAN").at(-1)!;
    expect(message.text).toBe(`${BYLINE}\n${mrkdwn}`);
    expect(message.blocks).toEqual(slackDisclosureBlocks({ byline: BYLINE, body: mrkdwn }));
    expect(JSON.stringify(message.blocks)).not.toContain("\"markdown\"");
  });

  it("sends a table above the limit as mrkdwn sections with the table in a code block", async () => {
    const { slack, adapter, context } = setup();
    const long = `${REPORT}\n\n${"字".repeat(SLACK_MARKDOWN_BLOCK_MAX)}`;
    await adapter.send({
      action: "reply", objectKey: "slack:D0ETHAN:main", target: { channel: "D0ETHAN" }, text: long, parts: { byline: BYLINE, body: long },
    }, { idempotencyKey: "reply:long" }, context);
    const blocks = slack.sent("D0ETHAN").at(-1)!.blocks!;
    expect(blocks.slice(1).every((block) => block.type === "section")).toBe(true);
    expect(JSON.stringify(blocks[1])).toContain("```");
  });

  it("turns @names into mentions inside the markdown block", async () => {
    const { slack, adapter, context } = setup();
    const body = `@Ethan 看一下：\n\n${REPORT}`;
    await adapter.send({
      action: "reply", objectKey: "slack:D0ETHAN:main", target: { channel: "D0ETHAN" }, text: body, parts: { byline: BYLINE, body },
    }, { idempotencyKey: "reply:mention" }, context);
    const message = slack.sent("D0ETHAN").at(-1)!;
    expect(message.blocks?.at(-1)).toEqual({ type: "markdown", text: `<@U0ETHAN> 看一下：\n\n${REPORT}` });
    expect(message.text).toContain("<@U0ETHAN> 看一下");
  });
});
