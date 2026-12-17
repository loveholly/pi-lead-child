// 通道派的子 agent 选模型时跳过用户停用的模型家族（工单 #647）。
// 回放：用户停用了 GPT，Lead 的目录里最便宜的是经代理的 magpie/auto/gpt-*，以前代查自动选中了它。
import { describe, expect, it } from "vitest";
import { lookupModelSpec, LookupModelUnavailableError } from "../src/lookup/session.js";
import { selectSmartModelSpec } from "../src/smart-model.js";
import type { LeadCatalogModel } from "../src/model-config.js";

function priced(spec: string, input: number, output: number): LeadCatalogModel {
  const slash = spec.indexOf("/");
  return {
    provider: spec.slice(0, slash), id: spec.slice(slash + 1), group: null, source: null, name: null, input: ["text"],
    efforts: [], defaultEffort: null, contextWindow: null, maxTokens: null, created: null, price: { input, output, cacheRead: null },
  };
}

const CATALOG = [
  priced("magpie/auto/gpt-6.2-sol", 10, 40),
  priced("magpie/auto/gpt-6.1-terra", 0.5, 2),
  priced("vibeproxy/claude-sonnet-5-5", 3, 15),
  priced("vibeproxy/claude-haiku-5-5", 3, 12),
];
const LEAD = "magpie/auto/gpt-6.2-sol";
const noGpt = { PLC_DISABLED_MODEL_FAMILIES: "gpt" };

describe("the agent task's model with a disabled family", () => {
  it("picks the cheap GPT model while nothing is disabled (the old behaviour)", () => {
    expect(selectSmartModelSpec({ env: {}, catalog: CATALOG, leadSpec: LEAD }).spec).toBe("magpie/auto/gpt-6.1-terra");
  });

  it("skips every GPT model, also through the gateway route, once GPT is disabled", () => {
    const choice = selectSmartModelSpec({ env: noGpt, catalog: CATALOG, leadSpec: LEAD });
    expect(choice.spec).toBe("vibeproxy/claude-haiku-5-5");
    expect(lookupModelSpec(choice.spec, CATALOG, noGpt)).toBe("vibeproxy/claude-haiku-5-5");
  });

  it("ignores PLC_SMART_MODEL when it names a disabled family", () => {
    const env = { ...noGpt, PLC_SMART_MODEL: "magpie/auto/gpt-6.1-terra" };
    expect(selectSmartModelSpec({ env, catalog: CATALOG, leadSpec: LEAD }).spec).toBe("vibeproxy/claude-haiku-5-5");
  });

  it("does not fall back to Lead's own GPT model: takes the cheapest model of another family", () => {
    const catalog = [priced("magpie/auto/gpt-6.2-sol", 10, 40), priced("vibeproxy/claude-sonnet-5-5", 30, 150)];
    const choice = selectSmartModelSpec({ env: noGpt, catalog, leadSpec: LEAD });
    expect(choice.spec).toBe(LEAD);
    expect(lookupModelSpec(choice.spec, catalog, noGpt)).toBe("vibeproxy/claude-sonnet-5-5");
  });

  it("fails clearly when the catalog has no model of another family", () => {
    expect(() => lookupModelSpec(LEAD, [priced(LEAD, 10, 40)], noGpt)).toThrow(LookupModelUnavailableError);
    expect(() => lookupModelSpec(LEAD, [priced(LEAD, 10, 40)], noGpt)).toThrow(/GPT/);
  });

  // 工单 #773：要判断力的意图用 Lead 自己的模型；它属于停用的家族时取别家里最贵的，不取最便宜的。
  it("takes the strongest model of another family for a review when Lead's own model is in a disabled family", () => {
    expect(lookupModelSpec(LEAD, CATALOG, noGpt, "strong")).toBe("vibeproxy/claude-sonnet-5-5");
    expect(lookupModelSpec(LEAD, CATALOG, noGpt)).toBe("vibeproxy/claude-haiku-5-5");
    expect(lookupModelSpec("vibeproxy/claude-sonnet-5-5", CATALOG, noGpt, "strong")).toBe("vibeproxy/claude-sonnet-5-5");
  });
});
