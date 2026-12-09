// 操作的输入校验不过时给调用方（多半是 Lead）的说明，ui-actions 和 ticket-actions 共用（工单 #624）。
// 原来只取 Value.Errors 的第一条，只说「/decision: must be equal to constant」，不说允许的值是什么，Lead 只能猜。
// 现在：固定值（const）和几个值之一（enum、字面量的 anyOf）写出全部允许的值；整个输入有几种写法（anyOf）时，
// 先找出调用方要的是哪一种，只报那一种的错；找不出时列出全部写法。
import type { TSchema } from "typebox";
import { Value } from "typebox/value";

interface SchemaShape {
  const?: unknown;
  enum?: unknown[];
  anyOf?: SchemaShape[];
  oneOf?: SchemaShape[];
  properties?: Record<string, SchemaShape>;
  items?: SchemaShape;
}

interface SchemaError {
  keyword: string;
  schemaPath: string;
  instancePath: string;
  params: { allowedValue?: unknown; allowedValues?: unknown[]; additionalProperties?: string[] };
  message: string;
}

// 输入的字段，给 Lead 看：固定值写成 name=值，几个固定值之一写成 name=a|b。整个输入有几种写法（anyOf）时用「或」连起来。
export function inputText(schema: TSchema): string {
  const shape = schema as SchemaShape;
  const branches = shape.anyOf ?? shape.oneOf;
  if (branches) return branches.map((branch) => inputText(branch as TSchema)).join(" 或 ");
  const fields = Object.entries(shape.properties ?? {}).map(([name, field]) => {
    const values = fixedValues(field);
    return values ? `${name}=${values.map(String).join("|")}` : name;
  });
  return fields.length ? `{${fields.join(", ")}}` : "{}";
}

// 一个字段只能取的几个固定值（const、enum、字面量的 anyOf）。不全是固定值时为 null。
function fixedValues(field: SchemaShape): unknown[] | null {
  if (field.const !== undefined) return [field.const];
  if (Array.isArray(field.enum) && field.enum.length) return field.enum;
  const branches = field.anyOf ?? field.oneOf;
  if (!branches?.length) return null;
  const values = branches.map(fixedValues);
  return values.every((value): value is unknown[] => value !== null) ? values.flat() : null;
}

// 输入里这个路径上的所有固定值（穿过 anyOf 的每个分支）。路径上不是固定值的分支不算。
function fixedValuesAt(schema: SchemaShape, segments: readonly string[]): unknown[] {
  const branches = schema.anyOf ?? schema.oneOf;
  if (branches) return branches.flatMap((branch) => fixedValuesAt(branch, segments));
  if (!segments.length) return fixedValues(schema) ?? [];
  const [head, ...rest] = segments;
  const next = schema.properties?.[head!] ?? (schema.items && /^\d+$/.test(head!) ? schema.items : undefined);
  return next ? fixedValuesAt(next, rest) : [];
}

function segmentsOf(instancePath: string): string[] {
  return instancePath.split("/").slice(1).map((part) => part.replace(/~1/g, "/").replace(/~0/g, "~"));
}

function valueAt(input: unknown, segments: readonly string[]): unknown {
  let current = input;
  for (const segment of segments) {
    if (!current || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function sameValue(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

// 整个输入是几种写法之一（顶层 anyOf）时，调用方要的是哪一种：固定值的字段（例如 decision=select）都对上的那一种。
// 正好一种时返回它的下标；没有、或者不止一种时为 null。
function chosenBranch(errors: readonly SchemaError[], count: number): number | null {
  const wrongFixed = new Set<number>();
  for (const error of errors) {
    const match = /^#\/(?:anyOf|oneOf)\/(\d+)/.exec(error.schemaPath);
    if (match && (error.keyword === "const" || error.keyword === "enum")) wrongFixed.add(Number(match[1]));
  }
  const left = Array.from({ length: count }, (_, index) => index).filter((index) => !wrongFixed.has(index));
  return left.length === 1 ? left[0]! : null;
}

function show(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

/**
 * 输入不合 schema 时的说明（不带句号结尾的一段）。合法时为 null。
 * 例：`/decision 只能是 select、respond、dismiss 之一，传的是 "choose"。input 的写法：{decision=select, optionId} 或 …`
 */
export function describeInputErrors(schema: TSchema, input: unknown): string | null {
  let errors = [...Value.Errors(schema, input)] as SchemaError[];
  if (!errors.length) return null;
  const shape = schema as SchemaShape;
  const branches = shape.anyOf ?? shape.oneOf;
  const branch = branches ? chosenBranch(errors, branches.length) : null;
  if (branch !== null) {
    const prefix = new RegExp(`^#/(?:anyOf|oneOf)/${branch}(?:/|$)`);
    errors = errors.filter((error) => prefix.test(error.schemaPath));
  }
  const lines: string[] = [];
  // 固定值的错：同一个路径上合并成一句，写出全部允许的值。传的值本来就是其中之一时（别的分支要的固定值），不是这里错了。
  const fixedPaths = new Set<string>();
  for (const error of errors) {
    if (error.keyword !== "const" && error.keyword !== "enum") continue;
    if (fixedPaths.has(error.instancePath)) continue;
    fixedPaths.add(error.instancePath);
    const segments = segmentsOf(error.instancePath);
    const given = valueAt(input, segments);
    const fromSchema = branch !== null && branches ? fixedValuesAt(branches[branch]!, segments) : fixedValuesAt(shape, segments);
    const fromErrors = errors.filter((other) => other.instancePath === error.instancePath)
      .flatMap((other) => other.keyword === "const" ? [other.params.allowedValue] : other.params.allowedValues ?? []);
    const allowed = (fromSchema.length ? fromSchema : fromErrors)
      .filter((value, index, all) => all.findIndex((other) => sameValue(other, value)) === index);
    if (allowed.some((value) => sameValue(value, given))) continue;
    const field = error.instancePath || "input";
    const choices = allowed.map(show).join("、");
    lines.push(allowed.length === 1
      ? `${field} 只能是 ${choices}，传的是 ${JSON.stringify(given)}`
      : `${field} 只能是 ${choices} 之一，传的是 ${JSON.stringify(given)}`);
  }
  // 别的错。整个输入有几种写法又认不出是哪一种时，各个分支的「缺字段」不报（下面列出全部写法），只报多出来的字段。
  const unclear = branches !== undefined && branch === null;
  const extra = new Set<string>();
  const others = new Set<string>();
  for (const error of errors) {
    if (["const", "enum", "anyOf", "oneOf", "boolean"].includes(error.keyword)) continue;
    if (error.keyword === "additionalProperties") {
      for (const name of error.params.additionalProperties ?? []) extra.add(`${error.instancePath}/${name}`.replace(/^\//, ""));
      continue;
    }
    if (unclear && error.keyword === "required") continue;
    others.add(`${error.instancePath || "input"}: ${error.message}`);
  }
  if (extra.size) lines.push(`没有这些字段：${[...extra].join("、")}`);
  lines.push(...[...others].slice(0, 3));
  if (!lines.length && unclear) lines.push("input 不合任何一种写法");
  if (!lines.length) {
    const first = errors.find((error) => !["anyOf", "oneOf", "boolean"].includes(error.keyword)) ?? errors[0]!;
    lines.push(`${first.instancePath || "input"}: ${first.message}`);
  }
  return `${lines.join("；")}。input 的写法：${inputText(schema)}`;
}
