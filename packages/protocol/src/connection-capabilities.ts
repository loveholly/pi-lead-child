// 派活授予的能力 → 连接工具的写入放行（工单 #707，2026-12-15）。
//
// 以前两边各管各的：派活时给的是「能力」（交接说明的「批准 PR」、pr_review 的 review_events），清单里的写入规则却由代码按工具名
// 写死（只放行 create、submit_pending、delete_pending）。能力给了，要用到的工具（例如关线程、回复评论）规则里没有，
// 执行者只能退回来找用户。现在只有一份映射：
//   - 能力（GrantCapability）是派活的词汇，和交接说明的能力同名（HandbookAbility 的 review_comment、approve），另加 request_changes。
//   - 每个连接在这里声明自己的工具元数据：哪个工具、参数是什么值时，属于哪个能力（CONNECTION_TOOL_CAPABILITIES）。这是数据，不是分支。
//   - 清单里的能力规则（RunGrantRule 的 tools: "declared"）只写能力和对象（哪个 PR）。连接中心每次调用时，
//     按被调用工具声明的能力核对（run-grants.ts 的 checkGrantCall）：授权里有这个能力，这个能力用到的工具都放行；没有的照旧拒绝。
// 检查的代码不认识任何一个工具名。换一个连接（例如 GitLab）只要在 CONNECTION_TOOL_CAPABILITIES 里加一项。
// 「什么时候能批准」（线程都关了、head 一致、CI 不失败）不是写入放行的事：写在评审 agent 的 skill 和校验脚本里
// （engine 的 child-skills/executor/skills/plc-pr-review）。
import type { GrantArgRule } from "./run-grants.ts";

/** 派活能授予的写入能力。和交接说明的能力同名。 */
export const GRANT_CAPABILITIES = ["review_comment", "request_changes", "approve"] as const;
export type GrantCapability = typeof GRANT_CAPABILITIES[number];

export function isGrantCapability(value: unknown): value is GrantCapability {
  return typeof value === "string" && (GRANT_CAPABILITIES as readonly string[]).includes(value);
}

/** 一个工具声明的一种用途：属于哪个能力，这时参数要满足什么（和规则的 args 同一种写法）。 */
export interface ToolCapabilityDeclaration {
  capability: GrantCapability;
  args?: Readonly<Record<string, GrantArgRule>>;
}

/**
 * 一个连接的工具元数据。
 *   target   能力规则指向的对象（一个 PR 或 MR）用哪几个参数认：参数名 → 对象的哪一项（owner、repo、number）。
 *   tools    工具的线上名字 → 它声明的用途。一个工具可以属于几个能力；没声明的写工具不属于任何能力，能力规则不放行它。
 */
export interface ConnectionCapabilityProfile {
  target: Readonly<Record<string, "owner" | "repo" | "number">>;
  tools: Readonly<Record<string, readonly ToolCapabilityDeclaration[]>>;
}

const methods = (...values: string[]): GrantArgRule => ({ oneOf: values });
const optionalEvent = (event: string): GrantArgRule => ({ oneOf: [event], optional: true });

/**
 * 各个连接的工具元数据（按连接的 key 或别名）。
 *
 * github（github/github-mcp-server 的线上名字）：
 *   - 评论（review_comment）：建、删待提交的评审，以 COMMENT 提交；加行内评论；回复评论；关、重开线程。
 *   - 要求改动（request_changes）：同一套待提交的评审，以 REQUEST_CHANGES 提交；加行内评论。
 *   - 批准（approve）：同一套待提交的评审，以 APPROVE 提交；加行内评论；回复评论、关线程（批准前线程要都关掉）。
 */
export const CONNECTION_TOOL_CAPABILITIES: Readonly<Record<string, ConnectionCapabilityProfile>> = {
  github: {
    target: { owner: "owner", repo: "repo", pullNumber: "number" },
    tools: {
      pull_request_review_write: [
        { capability: "review_comment", args: { method: methods("create", "submit_pending", "delete_pending", "resolve_thread", "unresolve_thread"), event: optionalEvent("COMMENT") } },
        { capability: "request_changes", args: { method: methods("create", "submit_pending", "delete_pending"), event: optionalEvent("REQUEST_CHANGES") } },
        { capability: "approve", args: { method: methods("create", "submit_pending", "delete_pending", "resolve_thread"), event: optionalEvent("APPROVE") } },
      ],
      add_comment_to_pending_review: [{ capability: "review_comment" }, { capability: "request_changes" }, { capability: "approve" }],
      add_reply_to_pull_request_comment: [{ capability: "review_comment" }, { capability: "approve" }],
    },
  },
};

/** 一个连接（key 或别名里任一个）的工具元数据。没有时为 null。 */
export function connectionCapabilityProfile(names: readonly string[]): ConnectionCapabilityProfile | null {
  for (const name of names) {
    const profile = CONNECTION_TOOL_CAPABILITIES[name.toLowerCase()];
    if (profile) return profile;
  }
  return null;
}

/** 一个工具声明的用途。连接或工具没有声明时是空的。 */
export function declaredToolCapabilities(names: readonly string[], tool: string): readonly ToolCapabilityDeclaration[] {
  return connectionCapabilityProfile(names)?.tools[tool] ?? [];
}

/** 能力规则指向一个对象时的参数约束（按连接声明的 target 参数名）。连接没有声明时为 null。 */
export function capabilityTargetArgs(
  connection: string, target: { owner: string; repo: string; number: number },
): Record<string, GrantArgRule> | null {
  const profile = connectionCapabilityProfile([connection]);
  if (!profile) return null;
  return Object.fromEntries(Object.entries(profile.target).map(([arg, part]) => [arg, { oneOf: [target[part]] }]));
}
