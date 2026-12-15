import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  capabilityProfileFor, checkGrantCall, computeRunGrant, DEFAULT_INTENT_GRANT_BOUNDS, GRANT_CAPABILITIES, GRANT_REVIEW_EVENTS,
  GrantError, grantRuleCoversTool, repositoryConnectionOf, grantRuleToolHint, isRunGrant, parseConnectionCapabilityProfile, pullRequestReviewRules,
  REVIEW_EVENT_CAPABILITY, USER_PR_REVIEW_BOUND, widenRunGrant, withoutGrantRules, type ConnectionCapabilityProfile, type GrantLocalRepo,
  type RunGrant,
} from "../src/index.ts";

// GitHub 的工具元数据：随评审 agent 的 skill 发的数据文件（连接中心运行时由 core 的 loadConnectionCapabilityProfiles 加载）。
const GITHUB_PROFILE_PATH = join(import.meta.dirname, "..", "..", "engine", "src", "child-skills", "executor", "skills", "plc-pr-review", "connections", "github.json");
const GITHUB: ConnectionCapabilityProfile = parseConnectionCapabilityProfile(JSON.parse(readFileSync(GITHUB_PROFILE_PATH, "utf8")));

const LOCAL: Record<string, GrantLocalRepo> = {
  "pi-lead-child": { name: "pi-lead-child", root: "/repos/pi-lead-child", github: "loveholly/pi-lead-child" },
  x: { name: "x", root: "/repos/x", github: "Acme/x" },
};
const resolveLocalRepo = (name: string) => LOCAL[name] ?? null;
const PR = { owner: "Acme", repo: "x", number: 101 };

const githubCall = (tool: string, facts: Record<string, unknown>, readOnly = false) =>
  ({ connection: "github", tool, readOnly, facts, profile: GITHUB });

describe("computeRunGrant: the upper bound by intent ∩ the scope Lead picked", () => {
  it("gives a code review read access to the PR's repo and COMMENT on that PR only", () => {
    const { grant, dropped } = computeRunGrant({ repositoryConnection: "github", intent: "code_review", scope: { pullRequest: PR }, resolveLocalRepo });
    expect(isRunGrant(grant)).toBe(true);
    expect(dropped).toEqual([]);
    expect(grant.rules.map((rule) => rule.label)).toEqual([
      "只读 Acme/x",
      "只在 Acme/x#101 上发 COMMENT",
    ]);
    // 评审的规则只写能力和对象：放行哪些工具由连接声明的工具元数据决定（connection-capabilities.ts）。
    expect(grant.rules[1]).toEqual({
      id: "review:acme/x#101:comment", connection: "github", tools: "declared", capabilities: ["review_comment"],
      target: { owner: "Acme", repo: "x", number: 101 }, label: "只在 Acme/x#101 上发 COMMENT",
    });
  });

  it("drops what Lead asks beyond the bound and says what it dropped", () => {
    const { grant, dropped } = computeRunGrant({ repositoryConnection: "github",
      intent: "code_review",
      scope: { pullRequest: PR, repos: ["Acme/x", "Acme/secrets"], reviewEvents: ["COMMENT", "APPROVE"], connections: ["cdp"], localRepos: ["pi-lead-child", "x"] },
      resolveLocalRepo,
    });
    expect(dropped).toEqual([
      "只能读 PR 所在的仓库，丢掉了 Acme/secrets",
      "只能读 PR 所在的仓库，丢掉了本地仓库 pi-lead-child",
      "这个意图不能发 APPROVE",
      "这个意图不能用 cdp",
    ]);
    expect(grant.localRepos).toEqual([LOCAL.x]);
    expect(grant.rules.some((rule) => rule.label.includes("APPROVE"))).toBe(false);
  });

  it("lets Lead narrow an approve request down to COMMENT", () => {
    const wide = computeRunGrant({ repositoryConnection: "github", intent: "approve", scope: { pullRequest: PR }, resolveLocalRepo }).grant;
    expect(wide.rules.map((rule) => rule.label)).toContain("只在 Acme/x#101 上发 COMMENT，可以 APPROVE");
    const narrow = computeRunGrant({ repositoryConnection: "github", intent: "approve", scope: { pullRequest: PR, reviewEvents: ["COMMENT"] }, resolveLocalRepo }).grant;
    expect(narrow.rules.map((rule) => rule.label)).toContain("只在 Acme/x#101 上发 COMMENT");
  });

  it("requires a PR for the review intents", () => {
    expect(() => computeRunGrant({ repositoryConnection: "github", intent: "approve", scope: {}, resolveLocalRepo })).toThrow(GrantError);
  });

  it("gives a knowledge question the repos Lead picked, CDP read, and nothing to write", () => {
    const { grant, dropped } = computeRunGrant({ repositoryConnection: "github",
      intent: "knowledge",
      scope: { repos: ["Acme/a", "Acme/b"], localRepos: ["pi-lead-child", "nope"], pullRequest: PR },
      resolveLocalRepo,
    });
    expect(dropped).toEqual([
      "这个意图不针对 PR，没有给 Acme/x#101 写权限",
      "找不到本地仓库 nope",
    ]);
    expect(grant.rules.map((rule) => rule.label)).toEqual([
      "只读 Acme/a", "只读 Acme/b", "只读 Acme/x", "只读本地仓库 pi-lead-child", "只读 cdp",
    ]);
  });

  it("caps the number of repos", () => {
    const { dropped } = computeRunGrant({ repositoryConnection: "github",
      intent: "progress", scope: { repos: ["o/a", "o/b", "o/c", "o/d", "o/e"] }, resolveLocalRepo,
    });
    expect(dropped).toEqual(["最多读 4 个 GitHub 仓库，丢掉了 o/e"]);
  });

  it("uses a bound the channel passes instead of the default table", () => {
    const { grant } = computeRunGrant({ repositoryConnection: "github",
      intent: "approve", scope: { pullRequest: PR },
      bound: { ...DEFAULT_INTENT_GRANT_BOUNDS.approve, reviewEvents: ["COMMENT"] },
      resolveLocalRepo,
    });
    expect(grant.rules.some((rule) => rule.label.includes("APPROVE"))).toBe(false);
  });
});

// 用户本人要的 PR 评审（lead-self-routing spec B，2026-10-28）：评审 agent 自己发，结论可以是要求改动（用户的笔记 #47）。
// 外部的人请用户 review 时照旧不能代用户要求改动（DEFAULT_INTENT_GRANT_BOUNDS）。
describe("a review the user asked for", () => {
  const requestChanges = githubCall("pull_request_review_write", {
    owner: "Acme", repo: "x", pullNumber: 101, method: "submit_pending", event: "REQUEST_CHANGES",
  });

  it("may request changes on that PR; a review someone outside asked for still may not", () => {
    const own = computeRunGrant({ repositoryConnection: "github",
      intent: "code_review", scope: { pullRequest: PR, reviewEvents: ["COMMENT", "REQUEST_CHANGES"] }, bound: USER_PR_REVIEW_BOUND, resolveLocalRepo,
    });
    expect(own.dropped).toEqual([]);
    expect(checkGrantCall(own.grant, requestChanges).ok).toBe(true);
    expect(checkGrantCall(own.grant, { ...requestChanges, facts: { ...requestChanges.facts, pullNumber: 102 } }).ok).toBe(false);
    const outside = computeRunGrant({ repositoryConnection: "github",
      intent: "code_review", scope: { pullRequest: PR, reviewEvents: ["COMMENT", "REQUEST_CHANGES"] }, resolveLocalRepo,
    });
    expect(outside.dropped).toContain("这个意图不能发 REQUEST_CHANGES");
    expect(checkGrantCall(outside.grant, requestChanges).ok).toBe(false);
    expect(DEFAULT_INTENT_GRANT_BOUNDS.code_review.reviewEvents).not.toContain("REQUEST_CHANGES");
    expect(DEFAULT_INTENT_GRANT_BOUNDS.approve.reviewEvents).not.toContain("REQUEST_CHANGES");
  });
});

describe("checkGrantCall: every call is checked against the grant's arguments", () => {
  const review = computeRunGrant({ repositoryConnection: "github", intent: "code_review", scope: { pullRequest: PR, localRepos: ["x"] }, resolveLocalRepo }).grant;

  it("allows reads of the granted repo, case-insensitively", () => {
    expect(checkGrantCall(review, githubCall("get_file_contents", { owner: "acme", repo: "X", path: "a.ts" }, true)).ok).toBe(true);
  });

  it("refuses reads of another repo and reads without a repo", () => {
    expect(checkGrantCall(review, githubCall("get_file_contents", { owner: "Acme", repo: "y" }, true)))
      .toEqual({ ok: false, reason: "参数 repo 是 y，只能是 x（规则 read:github:acme/x「只读 Acme/x」）" });
    expect(checkGrantCall(review, githubCall("search_code", { query: "foo" }, true)).ok).toBe(false);
  });

  it("allows a COMMENT review on the PR, with replies and resolving threads, and refuses APPROVE, another PR, and other methods", () => {
    const base = { owner: "Acme", repo: "x", pullNumber: 101 };
    expect(checkGrantCall(review, githubCall("pull_request_review_write", { ...base, method: "create" })).ok).toBe(true);
    expect(checkGrantCall(review, githubCall("pull_request_review_write", { ...base, method: "submit_pending", event: "COMMENT" })).ok).toBe(true);
    const approve = checkGrantCall(review, githubCall("pull_request_review_write", { ...base, method: "submit_pending", event: "APPROVE" }));
    expect(approve).toEqual({
      ok: false,
      reason: "这样调用 pull_request_review_write 要用能力 approve，授权里只有 review_comment（规则 review:acme/x#101:comment「只在 Acme/x#101 上发 COMMENT」）",
    });
    expect(checkGrantCall(review, githubCall("pull_request_review_write", { ...base, pullNumber: 102, method: "create" })))
      .toEqual({ ok: false, reason: "参数 pullNumber 是 102，只能是 101（规则 review:acme/x#101:comment「只在 Acme/x#101 上发 COMMENT」）" });
    expect(checkGrantCall(review, githubCall("pull_request_review_write", { ...base, method: "merge" })))
      .toEqual({ ok: false, reason: "参数 method 是 merge，只能是 create、submit_pending、delete_pending、resolve_thread、unresolve_thread（能力 review_comment 下）（规则 review:acme/x#101:comment「只在 Acme/x#101 上发 COMMENT」）" });
    // #706（2026-12-15）：评论的能力给了，关线程的写入却被拒。现在评论这个能力用到的工具都放行。
    expect(checkGrantCall(review, githubCall("pull_request_review_write", { ...base, method: "resolve_thread", threadId: "t" })).ok).toBe(true);
    expect(checkGrantCall(review, githubCall("add_reply_to_pull_request_comment", { ...base, commentId: 7, body: "改好了" })).ok).toBe(true);
    expect(checkGrantCall(review, githubCall("add_comment_to_pending_review", { ...base, path: "a.ts", line: 3 })).ok).toBe(true);
  });

  it("refuses write tools no granted capability uses, naming the rules that can write", () => {
    expect(checkGrantCall(review, githubCall("merge_pull_request", { owner: "Acme", repo: "x", pullNumber: 101 })))
      .toEqual({
        ok: false,
        reason: "merge_pull_request 会写入 github，清单里没有放行它的规则（这个连接上能写的规则：规则 review:acme/x#101:comment「只在 Acme/x#101 上发 COMMENT」）",
      });
  });

  it("matches a connection by its alias", () => {
    const knowledge = computeRunGrant({ repositoryConnection: "github", intent: "knowledge", scope: { connections: ["cdp"] }, resolveLocalRepo }).grant;
    expect(checkGrantCall(knowledge, { connection: "custom-3", aliases: ["cdp"], tool: "search_audiences", readOnly: true, facts: {} }).ok).toBe(true);
    expect(checkGrantCall(knowledge, { connection: "custom-3", tool: "search_audiences", readOnly: true, facts: {} }))
      .toEqual({ ok: false, reason: "清单里没有 custom-3 这个连接" });
  });

  it("checks local reads by repo name", () => {
    expect(checkGrantCall(review, { connection: "local", tool: "read_file", readOnly: true, facts: { repo: "x" } }).ok).toBe(true);
    expect(checkGrantCall(review, { connection: "local", tool: "read_file", readOnly: true, facts: { repo: "pi-lead-child" } }).ok).toBe(false);
  });
});

describe("widening by the user and undoing it", () => {
  const review = computeRunGrant({ repositoryConnection: "github", intent: "code_review", scope: { pullRequest: PR }, resolveLocalRepo }).grant;

  it("adds APPROVE on the PR beyond the intent's bound, and only the rules that are new", () => {
    const widened = widenRunGrant(review, { pullRequest: PR, reviewEvents: ["COMMENT", "APPROVE"] }, resolveLocalRepo);
    expect(widened.added.map((rule) => rule.label)).toEqual(["只在 Acme/x#101 上发 COMMENT，可以 APPROVE"]);
    const call = githubCall("pull_request_review_write", { owner: "Acme", repo: "x", pullNumber: 101, method: "submit_pending", event: "APPROVE" });
    expect(checkGrantCall(widened.grant, call).ok).toBe(true);
    const undone = withoutGrantRules(widened.grant, widened.added.map((rule) => rule.id));
    expect(undone).toEqual(review);
    expect(checkGrantCall(undone, call).ok).toBe(false);
  });

  it("adds a local repo with its root and removes it on undo", () => {
    const widened = widenRunGrant(review, { localRepos: ["pi-lead-child", "nope"] }, resolveLocalRepo);
    expect(widened.unresolved).toEqual(["nope"]);
    expect(widened.grant.localRepos).toEqual([LOCAL["pi-lead-child"]]);
    const undone = withoutGrantRules(widened.grant, widened.added.map((rule) => rule.id), widened.addedLocalRepos.map((entry) => entry.name));
    expect(undone).toEqual(review);
  });

  it("refuses review events without a PR", () => {
    expect(() => widenRunGrant(review, { reviewEvents: ["APPROVE"] }, resolveLocalRepo)).toThrow(GrantError);
  });

  it("keeps the grant valid against the schema", () => {
    const grant: RunGrant = widenRunGrant(review, { connections: ["atlassian"], repos: ["o/r"] }, resolveLocalRepo).grant;
    expect(isRunGrant(grant)).toBe(true);
  });
});

// 工单 #707（2026-12-15）：派活授予的能力和写入放行由同一份映射得出。能力规则只写能力和对象，
// 工具和参数来自连接声明的工具元数据（connection-capabilities.ts）；检查的代码不认识工具名。
describe("capabilities: what a grant gives and what the connection's tools declare", () => {
  const base = { owner: "Acme", repo: "x", pullNumber: 101 };
  const approveGrant = computeRunGrant({ repositoryConnection: "github", intent: "approve", scope: { pullRequest: PR }, resolveLocalRepo }).grant;
  const commentGrant = computeRunGrant({ repositoryConnection: "github", intent: "code_review", scope: { pullRequest: PR }, resolveLocalRepo }).grant;

  it("lets an approve grant use every tool approving needs: pending review, replies, resolving threads, APPROVE", () => {
    for (const facts of [
      { ...base, method: "create" },
      { ...base, method: "resolve_thread", threadId: "PRRT_1" },
      { ...base, method: "submit_pending", event: "APPROVE", commitID: "a".repeat(40) },
      { ...base, method: "create", event: "APPROVE" },
    ]) expect(checkGrantCall(approveGrant, githubCall("pull_request_review_write", facts)).ok, JSON.stringify(facts)).toBe(true);
    expect(checkGrantCall(approveGrant, githubCall("add_reply_to_pull_request_comment", { ...base, commentId: 1, body: "ok" })).ok).toBe(true);
    expect(checkGrantCall(approveGrant, githubCall("add_comment_to_pending_review", { ...base, path: "a.ts", line: 1 })).ok).toBe(true);
  });

  it("refuses what the grant does not give, saying which capability is missing and which rule refused", () => {
    const requestChanges = checkGrantCall(approveGrant, githubCall("pull_request_review_write", { ...base, method: "submit_pending", event: "REQUEST_CHANGES" }));
    expect(requestChanges).toEqual({
      ok: false,
      reason: "这样调用 pull_request_review_write 要用能力 request_changes，授权里只有 review_comment、approve"
        + "（规则 review:acme/x#101:approve+comment「只在 Acme/x#101 上发 COMMENT，可以 APPROVE」）",
    });
    const approve = checkGrantCall(commentGrant, githubCall("pull_request_review_write", { ...base, method: "create", event: "APPROVE" }));
    expect(approve.ok).toBe(false);
    expect((approve as { reason: string }).reason).toContain("要用能力 approve");
    // 没声明属于任何能力的写工具：能力规则不放行。
    expect(checkGrantCall(approveGrant, githubCall("add_issue_comment", { owner: "Acme", repo: "x", issue_number: 101, body: "x" })).ok).toBe(false);
    // 对象不对：别的仓库、别的 PR。
    expect(checkGrantCall(approveGrant, githubCall("pull_request_review_write", { ...base, repo: "y", method: "resolve_thread" })).ok).toBe(false);
  });

  it("decides which tools a rule covers from the declarations, and shows the agent what it may fill in", () => {
    const rule = approveGrant.rules.find((entry) => entry.tools === "declared")!;
    const on = (tool: string, connection = "github", profile: ConnectionCapabilityProfile | null = GITHUB) => ({ connection, tool, readOnly: false, profile });
    expect(grantRuleCoversTool(rule, on("pull_request_review_write"))).toBe(true);
    expect(grantRuleCoversTool(rule, on("add_reply_to_pull_request_comment"))).toBe(true);
    expect(grantRuleCoversTool(rule, on("merge_pull_request"))).toBe(false);
    expect(grantRuleCoversTool(rule, on("pull_request_review_write", "github", null))).toBe(false);
    expect(grantRuleCoversTool(rule, on("pull_request_review_write", "gitlab"))).toBe(false);
    const commentRule = commentGrant.rules.find((entry) => entry.tools === "declared")!;
    expect(grantRuleCoversTool(commentRule, on("add_reply_to_pull_request_comment"))).toBe(true);
    expect(grantRuleToolHint(rule, { tool: "add_reply_to_pull_request_comment", profile: GITHUB }))
      .toBe("只在 Acme/x#101 上发 COMMENT，可以 APPROVE（review_comment；approve）");
    expect(grantRuleToolHint(commentRule, { tool: "pull_request_review_write", profile: GITHUB })).toContain("event=COMMENT（可不填）");
  });

  it("maps every review event to a capability, and the shipped metadata names only known capabilities", () => {
    for (const event of GRANT_REVIEW_EVENTS) expect(GRANT_CAPABILITIES).toContain(REVIEW_EVENT_CAPABILITY[event]);
    expect(Object.keys(GITHUB.target).length).toBeGreaterThan(0);
    for (const [tool, declarations] of Object.entries(GITHUB.tools)) {
      for (const declaration of declarations) expect(GRANT_CAPABILITIES, tool).toContain(declaration.capability);
    }
  });

  it("refuses every write on a connection without metadata, naming the rule", () => {
    const check = checkGrantCall(approveGrant, { ...githubCall("pull_request_review_write", { ...base, method: "create" }), profile: null });
    expect(check).toEqual({
      ok: false,
      reason: "连接 github 没有工具元数据，能力规则不放行它的写工具（规则 review:acme/x#101:approve+comment「只在 Acme/x#101 上发 COMMENT，可以 APPROVE」）",
    });
  });

  // 换一个连接只加一份数据：这里是一个虚构的代码托管服务，参数名和工具名都和 GitHub 不同，检查的代码不用改。
  it("works for any connection that ships metadata, with its own argument and tool names", () => {
    const forge = parseConnectionCapabilityProfile({
      connection: "acme-forge",
      target: { project: "repo", namespace: "owner", mr_iid: "number" },
      tools: {
        merge_request_note: [{ capability: "review_comment" }, { capability: "approve" }],
        merge_request_approve: [{ capability: "approve" }],
        discussion_resolve: [{ capability: "approve", args: { resolved: { oneOf: [true] } } }],
      },
    });
    expect(capabilityProfileFor([GITHUB, forge], ["custom-9", "ACME-forge"])).toBe(forge);
    const grant: RunGrant = {
      version: 1, intent: "approve", localRepos: [],
      rules: pullRequestReviewRules("acme-forge", { owner: "team", repo: "app", number: 7 }, ["COMMENT", "APPROVE"], "zh"),
    };
    const call = (tool: string, facts: Record<string, unknown>) => ({ connection: "acme-forge", tool, readOnly: false, facts, profile: forge });
    const mr = { namespace: "team", project: "app", mr_iid: 7 };
    expect(checkGrantCall(grant, call("merge_request_approve", mr)).ok).toBe(true);
    expect(checkGrantCall(grant, call("discussion_resolve", { ...mr, resolved: true })).ok).toBe(true);
    expect(checkGrantCall(grant, call("discussion_resolve", { ...mr, resolved: false })).ok).toBe(false);
    expect(checkGrantCall(grant, call("merge_request_approve", { ...mr, mr_iid: 8 })).ok).toBe(false);
    expect(checkGrantCall(grant, call("merge_request_merge", mr)).ok).toBe(false);
    const commentOnly: RunGrant = { ...grant, rules: pullRequestReviewRules("acme-forge", { owner: "team", repo: "app", number: 7 }, ["COMMENT"], "zh") };
    expect((checkGrantCall(commentOnly, call("merge_request_approve", mr)) as { reason: string }).reason).toContain("要用能力 approve");
  });

  // protocol 不写任何连接的名字：仓库和 PR 所在的连接由调用方从工具元数据取（core 的 repositoryConnection）。
  it("takes the repository connection from the metadata, and refuses to grant a PR without one", () => {
    const forge = parseConnectionCapabilityProfile({ connection: "acme-forge", target: { ns: "owner", project: "repo", iid: "number" }, tools: {} });
    const chat = parseConnectionCapabilityProfile({ connection: "acme-chat", target: { channel: "repo" }, tools: {} });
    expect(repositoryConnectionOf([chat, forge])).toBe("acme-forge");
    expect(repositoryConnectionOf([chat])).toBeNull();
    expect(repositoryConnectionOf([GITHUB, forge])).toBeNull();
    expect(repositoryConnectionOf([GITHUB])).toBe("github");
    expect(() => computeRunGrant({ intent: "code_review", scope: { pullRequest: PR }, resolveLocalRepo })).toThrow(GrantError);
    const { grant } = computeRunGrant({ repositoryConnection: "acme-forge", intent: "code_review", scope: { pullRequest: PR }, resolveLocalRepo });
    expect(grant.rules.map((rule) => [rule.id, rule.connection])).toEqual([
      ["read:acme-forge:acme/x", "acme-forge"], ["review:acme/x#101:comment", "acme-forge"],
    ]);
  });

  it("rejects metadata files in the wrong shape", () => {
    expect(() => parseConnectionCapabilityProfile({ connection: "x", target: {}, tools: {} })).toThrow(/target/);
    expect(() => parseConnectionCapabilityProfile({ connection: "x", target: { a: "owner" }, tools: { t: [{ capability: "merge" }] } })).toThrow(/格式不对/);
  });

  it("keeps grants stored before capabilities working: a rule that names its tools is checked as before", () => {
    const legacy: RunGrant = {
      version: 1, intent: "code_review", localRepos: [],
      rules: [{
        id: "review:acme/x#101:comment", connection: "github", tools: ["pull_request_review_write"], label: "只在 Acme/x#101 上发 COMMENT",
        args: { ...Object.fromEntries(Object.entries(base).map(([key, value]) => [key, { oneOf: [value] }])), method: { oneOf: ["create", "submit_pending", "delete_pending"] } },
      }],
    };
    expect(isRunGrant(legacy)).toBe(true);
    expect(checkGrantCall(legacy, githubCall("pull_request_review_write", { ...base, method: "create" })).ok).toBe(true);
    expect(checkGrantCall(legacy, githubCall("pull_request_review_write", { ...base, method: "resolve_thread" })).ok).toBe(false);
  });
});
