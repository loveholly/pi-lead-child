// 派活授予的能力 → 连接工具的写入放行（工单 #707，2026-12-15）。
//
// 以前两边各管各的：派活时给的是「能力」（交接说明的「批准 PR」、pr_review 的 review_events），清单里的写入规则却由代码按工具名
// 写死。能力给了，要用到的工具（例如关线程、回复评论）规则里没有，执行者只能退回来找用户。现在只有一份映射：
//   - 能力（GrantCapability）是派活的词汇，和交接说明的能力同名（HandbookAbility 的 review_comment、approve），另加 request_changes。
//   - 每个连接的工具元数据是一份数据文件（ConnectionCapabilityProfile）：哪个工具、参数是什么值时，属于哪个能力；能力指向的对象用哪几个
//     参数认。文件随 skill 一起发（engine 的 child-skills/<角色>/skills/<skill>/connections/*.json），core 的
//     loadConnectionCapabilityProfiles 加载，连接中心每次调用时把被调用连接的那一份交给 checkGrantCall。
//   - 清单里的能力规则（RunGrantRule 的 tools: "declared"）只写能力和对象。授权里有这个能力，这个能力用到的工具都放行；没有的照旧拒绝。
// 这里只有通用的格式、校验和匹配，不认识任何一个连接、任何一个工具名。换一个连接只要加一份数据文件。
// 「什么时候能批准」（线程都关了、head 一致、CI 不失败）不是写入放行的事：写在评审 agent 的 skill 和校验脚本里。
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

/** 派活能授予的写入能力。和交接说明的能力同名。 */
export const GRANT_CAPABILITIES = ["review_comment", "request_changes", "approve"] as const;
export type GrantCapability = typeof GRANT_CAPABILITIES[number];

export function isGrantCapability(value: unknown): value is GrantCapability {
  return typeof value === "string" && (GRANT_CAPABILITIES as readonly string[]).includes(value);
}

/** 能力规则指向的对象（一个 PR 或 MR）由哪几部分组成。 */
export const CAPABILITY_TARGET_PARTS = ["owner", "repo", "number"] as const;
export type CapabilityTargetPart = typeof CAPABILITY_TARGET_PARTS[number];

const ArgValue = Type.Union([Type.String({ maxLength: 200 }), Type.Number(), Type.Boolean()]);
// 和清单规则的参数约束同一种写法（run-grants.ts 的 GrantArgRule）。
const DeclaredArgRuleSchema = Type.Object({
  oneOf: Type.Array(ArgValue, { minItems: 1, maxItems: 20 }),
  optional: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

/** 一个工具声明的一种用途：属于哪个能力，这时参数要满足什么。 */
export const ToolCapabilityDeclarationSchema = Type.Object({
  capability: Type.Union(GRANT_CAPABILITIES.map((value) => Type.Literal(value))),
  args: Type.Optional(Type.Record(Type.String({ minLength: 1, maxLength: 60 }), DeclaredArgRuleSchema)),
}, { additionalProperties: false });
export type ToolCapabilityDeclaration = Static<typeof ToolCapabilityDeclarationSchema>;

/**
 * 一个连接的工具元数据（数据文件的格式）。
 *   description 给人看的说明。
 *   connection  连接的 key 或别名。
 *   target      能力规则指向的对象用哪几个参数认：参数名 → 对象的哪一部分（owner、repo、number）。
 *   tools       工具的线上名字 → 它声明的用途。一个工具可以属于几个能力；没声明的写工具不属于任何能力，能力规则不放行它。
 */
export const ConnectionCapabilityProfileSchema = Type.Object({
  // 给人看的说明（数据文件不能写注释）。
  description: Type.Optional(Type.String({ maxLength: 2_000 })),
  connection: Type.String({ minLength: 1, maxLength: 40 }),
  target: Type.Record(Type.String({ minLength: 1, maxLength: 60 }), Type.Union(CAPABILITY_TARGET_PARTS.map((value) => Type.Literal(value)))),
  tools: Type.Record(Type.String({ minLength: 1, maxLength: 100 }), Type.Array(ToolCapabilityDeclarationSchema, { minItems: 1, maxItems: 10 })),
}, { additionalProperties: false });
export type ConnectionCapabilityProfile = Static<typeof ConnectionCapabilityProfileSchema>;

/** 校验一份数据文件的内容。格式不对时抛错，写明第一处问题。 */
export function parseConnectionCapabilityProfile(value: unknown): ConnectionCapabilityProfile {
  if (!Value.Check(ConnectionCapabilityProfileSchema, value)) {
    const first = [...Value.Errors(ConnectionCapabilityProfileSchema, value)][0] as { instancePath?: string; message?: string } | undefined;
    throw new Error(`工具元数据的格式不对：${first ? `${first.instancePath || "/"} ${first.message ?? ""}`.trim() : "无法解析"}`);
  }
  if (!Object.keys(value.target).length) throw new Error("工具元数据的格式不对：target 至少要有一个参数");
  return value;
}

/** 几份元数据里，属于这个连接（key 或别名里任一个）的那一份。没有时为 null。 */
export function capabilityProfileFor(
  profiles: readonly ConnectionCapabilityProfile[], names: readonly string[],
): ConnectionCapabilityProfile | null {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  return profiles.find((profile) => wanted.has(profile.connection.toLowerCase())) ?? null;
}

/** 一个工具声明的用途。没有元数据或工具没有声明时是空的。 */
export function declaredToolCapabilities(profile: ConnectionCapabilityProfile | null | undefined, tool: string): readonly ToolCapabilityDeclaration[] {
  if (!profile || !Object.hasOwn(profile.tools, tool)) return [];
  return profile.tools[tool] ?? [];
}

/**
 * 代码仓库和 PR 所在的连接：工具元数据的 target 同时认 owner、repo 和 number（一个 PR 或 MR）的那一份。
 * 正好一份时是它的连接名；没有或者不止一份时为 null（调用方不能授权仓库和 PR，GrantError 会说明）。
 */
export function repositoryConnectionOf(profiles: readonly ConnectionCapabilityProfile[]): string | null {
  const found = profiles.filter((profile) => {
    const parts = new Set<string>(Object.values(profile.target));
    return CAPABILITY_TARGET_PARTS.every((part) => parts.has(part));
  });
  return found.length === 1 ? found[0]!.connection : null;
}
