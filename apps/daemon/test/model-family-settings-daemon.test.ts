// 停用一家模型走完两个入口（工单 #647）：设置页调 POST /v1/actions/model_family/<家族>/<操作>，Lead 调 perform_action，
// 都经操作层（engine 的 ui-actions catalog.ts 的 model_family）调同一个 RuntimeSettings.updateModelFamily：写 config.json 的
// runtimes.disabledModelFamilies 和环境变量 PLC_DISABLED_MODEL_FAMILIES；daemon 重启时读回；停机时环境变量复原。
// 停用以后派发、核查和选型怎样跳过它，在 packages/engine/test/model-family-disabled.test.ts。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLoopbackBinding, openDb, type Db } from "@pi-lead-child/store";
import { tempDir } from "@pi-lead-child/core/testing";
import { pickReviewRuntime, type RuntimeSwitchService } from "@pi-lead-child/engine";
import { createUiActionTools } from "@pi-lead-child/lead";
import { startDaemon } from "../src/server.js";
import { RuntimeSettings } from "../src/runtime-settings.js";
import { agentTaskTimeoutMs, DEFAULT_AGENT_TASK_TIMEOUT_MS } from "../src/agent-tasks.js";

let dir: string;
let dbPath: string;
let db: Db;
let daemon: Awaited<ReturnType<typeof startDaemon>> | null = null;
const before = process.env.PLC_DISABLED_MODEL_FAMILIES;

beforeEach(() => {
  dir = tempDir("plc-model-family-");
  dbPath = join(dir, "plc.db");
  db = openDb(dbPath);
  delete process.env.PLC_DISABLED_MODEL_FAMILIES;
});

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  if (before === undefined) delete process.env.PLC_DISABLED_MODEL_FAMILIES;
  else process.env.PLC_DISABLED_MODEL_FAMILIES = before;
});

const config = () => JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));

function sessionFactory(capture?: (args: any) => void) {
  return async (args: any) => (capture?.(args), {
    modelName: "stub/model",
    session: {
      sessionId: "stub-session",
      subscribe() { return () => {}; },
      async prompt() {}, async steer() {}, async followUp() {}, dispose() {},
    },
  });
}

const perform = (runtimeSettings: RuntimeSwitchService) => {
  const tool = createUiActionTools({ db, uiActionServices: { runtimeSettings }, currentTurnId: () => null })
    .find((candidate) => candidate.name === "perform_action") as any;
  return (family: string, action: "disable" | "enable", reason: string) =>
    tool.execute("t", { target_type: "model_family", target_id: family, action, reason });
};

describe("disabling a model family", () => {
  it("lets Lead disable GPT with a reason: config.json, the kernel's env list, and the reviewer choice skips Codex", async () => {
    const settings = new RuntimeSettings({ dataDir: dir });
    try {
      const result = await perform(settings)("gpt", "disable", "用户说执行者和核查员都不用 GPT");
      expect(JSON.parse(result.content[0].text)).toMatchObject({ target: { type: "model_family", id: "gpt" }, authority: "lead" });
      expect(config().runtimes).toEqual({
        disabledModelFamilies: ["gpt"],
        disabledModelFamiliesBy: { gpt: { by: "lead", reason: "用户说执行者和核查员都不用 GPT", at: expect.any(String) } },
      });
      expect(process.env.PLC_DISABLED_MODEL_FAMILIES).toBe("gpt");
      expect(pickReviewRuntime(db)).not.toBe("codex");
      expect(settings.modelFamilies().find((entry) => entry.id === "gpt")).toMatchObject({ enabled: false, disabledBy: { by: "lead" } });
    } finally {
      settings.close();
    }
    expect(process.env.PLC_DISABLED_MODEL_FAMILIES).toBeUndefined();
  });

  it("reads the list back from config.json when the daemon starts, and keeps the runtime list apart", async () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({ runtimes: { disabled: ["codex"], disabledModelFamilies: ["gpt", "nope"] } }));
    const env: Record<string, string | undefined> = {};
    const settings = new RuntimeSettings({ dataDir: dir, env });
    expect(env.PLC_DISABLED_MODEL_FAMILIES).toBe("gpt");
    expect(env.PLC_DISABLED_RUNTIMES).toBe("codex");
    await settings.updateModelFamily({ family: "gpt", enabled: true });
    expect(env.PLC_DISABLED_MODEL_FAMILIES).toBeUndefined();
    expect(config().runtimes).toEqual({ disabled: ["codex"], disabledModelFamilies: [] });
    settings.close();
  });

  it("serves the settings page through the same operation", async () => {
    daemon = await startDaemon({ dataDir: dir, dbPath, sessionFactory: sessionFactory() as any, gatewayPort: 0, log: () => {} });
    const owner = createLoopbackBinding(db, { name: "test-web" });
    const post = async (path: string) => {
      const response = await fetch(`http://127.0.0.1:${daemon!.pairedPort}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${owner.accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({ input: {} }),
      });
      return { status: response.status, body: await response.json() as any };
    };
    expect((await post("/v1/actions/model_family/gpt/disable")).status).toBe(200);
    expect(config().runtimes).toMatchObject({ disabledModelFamilies: ["gpt"], disabledModelFamiliesBy: { gpt: { by: "user" } } });
    expect(process.env.PLC_DISABLED_MODEL_FAMILIES).toBe("gpt");
    expect((await post("/v1/actions/model_family/gpt/enable")).status).toBe(200);
    expect(process.env.PLC_DISABLED_MODEL_FAMILIES).toBeUndefined();
    expect((await post("/v1/actions/model_family/nope/disable")).status).toBe(404);
  });
});

// 工单 #647：派单器的超时跟着子 agent 的时长上限走，再加 5 分钟收尾。
describe("the agent task dispatcher's timeout", () => {
  it("gives reviews and approvals 35 minutes and questions 20, as before", () => {
    expect(agentTaskTimeoutMs("approve")).toBe(35 * 60_000);
    expect(agentTaskTimeoutMs("code_review")).toBe(35 * 60_000);
    expect(agentTaskTimeoutMs("knowledge")).toBe(20 * 60_000);
    expect(DEFAULT_AGENT_TASK_TIMEOUT_MS).toBe(20 * 60_000);
    expect(agentTaskTimeoutMs("approve", 60_000)).toBe(6 * 60_000);
  });
});
