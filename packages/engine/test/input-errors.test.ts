// 操作的输入校验说明（工单 #624）：报错写出允许的值，整个输入有几种写法时先认出要的是哪一种。
import { describe, expect, it } from "vitest";
import { Type } from "typebox";
import { describeInputErrors, inputText } from "../src/input-errors.js";

const Strict = <T extends Parameters<typeof Type.Object>[0]>(properties: T) => Type.Object(properties, { additionalProperties: false });

describe("describeInputErrors", () => {
  it("is null for a valid input", () => {
    expect(describeInputErrors(Strict({ mode: Type.Literal("a") }), { mode: "a" })).toBeNull();
  });

  it("names every allowed value of a const, a literal union and an enum", () => {
    const schema = Strict({
      kind: Type.Literal("fixed"),
      mode: Type.Union([Type.Literal("fast"), Type.Literal("slow")]),
      level: Type.Enum(["low", "high"]),
    });
    const text = describeInputErrors(schema, { kind: "free", mode: "medium", level: "mid" })!;
    expect(text).toContain('/kind 只能是 fixed，传的是 "free"');
    expect(text).toContain('/mode 只能是 fast、slow 之一，传的是 "medium"');
    expect(text).toContain('/level 只能是 low、high 之一，传的是 "mid"');
    expect(text).toContain("input 的写法：{kind=fixed, mode=fast|slow, level=low|high}");
  });

  it("reports nested fixed values by their path", () => {
    const schema = Strict({ scope: Strict({ area: Type.Union([Type.Literal("ticket"), Type.Literal("delivery")]) }) });
    expect(describeInputErrors(schema, { scope: { area: "x" } })).toContain('/scope/area 只能是 ticket、delivery 之一，传的是 "x"');
  });

  it("reports only the errors of the variant the caller picked", () => {
    const schema = Type.Union([
      Strict({ op: Type.Literal("add"), name: Type.String({ minLength: 1 }) }),
      Strict({ op: Type.Literal("remove"), id: Type.Integer() }),
    ]);
    const text = describeInputErrors(schema, { op: "remove", id: "x" })!;
    expect(text).toContain("/id: must be integer");
    expect(text).not.toContain("只能是");
    expect(text).toBe("/id: must be integer。input 的写法：{op=add, name} 或 {op=remove, id}");
  });

  it("lists the variants when no variant fits", () => {
    const schema = Type.Union([Strict({ op: Type.Literal("add") }), Strict({ op: Type.Literal("remove") })]);
    expect(describeInputErrors(schema, {})).toBe("input 不合任何一种写法。input 的写法：{op=add} 或 {op=remove}");
  });
});

describe("inputText", () => {
  it("writes an empty input as {}", () => {
    expect(inputText(Strict({}))).toBe("{}");
  });
});
