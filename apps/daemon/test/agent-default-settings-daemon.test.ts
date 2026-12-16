// 缺省执行者和核查员走完两个入口（工单 #735）：设置页调 POST /v1/actions/agent_default/<executor|reviewer>/<set|clear>，
// Lead 调 perform_action，都经操作层（engine 的 ui-actions catalog.ts 的 agent_default）调同一个 RuntimeSettings.updateAgentDefault：
// 写 config.json 的 runtimes.defaults 和环境变量 PLC_DEFAULT_EXECUTOR、PLC_DEFAULT_REVIEWER；daemon 重启时读回；停机时复原。
// 各入口怎样用它，在 packages/runtime/test/agent-defaults.test.ts、packages/engine/test/agent-defaults.test.ts 和
// apps/daemon/test/agent-tasks.test.ts（通道派活）。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createLoopbackBinding, openDb, type Db } from "@pi-lead-child/store";
import { tempDir } from "@pi-lead-child/core/testing";
import { pickReviewRuntime, type RuntimeSwitchService } from "@pi-lead-child/engine";
import { pickAgentTaskRuntime } from "@pi-lead-child/runtime";
import { createUiActionTools } from "@pi-lead-child/lead";
import { startDaemon } from "../src/server.js";
import { RuntimeSettings } from "../src/runtime-settings.js";

const NAMES = ["PLC_DEFAULT_EXECUTOR", "PLC_DEFAULT_REVIEWER", "PLC_DISABLED_MODEL_FAMILIES"] as const;
let dir: string;
let dbPath: string;
let db: Db;
let daemon: Awaited<ReturnType<typeof startDaemon>> | null = null;
const before = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));

beforeEach(() => {
  dir = tempDir("plc-agent-default-");
  dbPath = join(dir, "plc.db");
  db = openDb(dbPath);
  for (const name of NAMES) delete process.env[name];
});

afterEach(async () => {
  await daemon?.close();
  daemon = null;
  for (const name of NAMES) {
    if (before[name] === undefined) delete process.env[name];
    else process.env[name] = before[name];
  }
});

const config = () => JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));

function sessionFactory() {
  return async () => ({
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
  return (role: string, action: "set" | "clear", reason: string, input?: Record<string, unknown>) =>
    tool.execute("t", { target_type: "agent_default", target_id: role, action, reason, ...(input ? { input } : {}) });
};

describe("the default executor and reviewer setting", () => {
  it("lets Lead set both from the user's words: config.json, the kernel's env, and the channel dispatch follows it", async () => {
    const settings = new RuntimeSettings({ dataDir: dir });
    try {
      const executor = await perform(settings)("executor", "set", "用户说执行者用 Claude Opus", { runtime: "claude", model: "opus" });
      expect(JSON.parse(executor.content[0].text)).toMatchObject({ target: { type: "agent_default", id: "executor" }, authority: "lead" });
      await perform(settings)("reviewer", "set", "用户说核查员用 Claude Opus high", { runtime: "claude", model: "opus", effort: "high" });
      expect(config().runtimes).toEqual({
        defaults: {
          executor: { runtime: "claude", model: "opus", effort: null },
          reviewer: { runtime: "claude", model: "opus", effort: "high" },
        },
        defaultsBy: {
          executor: { by: "lead", reason: "用户说执行者用 Claude Opus", at: expect.any(String) },
          reviewer: { by: "lead", reason: "用户说核查员用 Claude Opus high", at: expect.any(String) },
        },
      });
      expect(JSON.parse(process.env.PLC_DEFAULT_REVIEWER!)).toEqual({ runtime: "claude", model: "opus", effort: "high" });
      expect(pickAgentTaskRuntime()).toMatchObject({ runtime: "claude", model: "opus" });
      expect(pickReviewRuntime(db)).toBe("claude");
      await perform(settings)("executor", "clear", "用户不再固定执行者");
      expect(process.env.PLC_DEFAULT_EXECUTOR).toBeUndefined();
      expect(config().runtimes.defaults).toEqual({ reviewer: { runtime: "claude", model: "opus", effort: "high" } });
    } finally {
      settings.close();
    }
    expect(process.env.PLC_DEFAULT_REVIEWER).toBeUndefined();
  });

  it("refuses a default the user's own rules block, an unknown runtime, and a model the runtime cannot run", async () => {
    const env: Record<string, string | undefined> = { PLC_DISABLED_MODEL_FAMILIES: "gemini" };
    const settings = new RuntimeSettings({ dataDir: dir, env });
    await expect(settings.updateAgentDefault({ role: "executor", value: { runtime: "pi", model: "magpie/gemini/gemini-3.8-flash" } }))
      .rejects.toThrow(/不能把缺省执行者定成.*Gemini/);
    await expect(settings.updateAgentDefault({ role: "executor", value: { runtime: "nope" } })).rejects.toThrow(/没有这个执行器/);
    expect(env.PLC_DEFAULT_EXECUTOR).toBeUndefined();
    settings.close();
  });

  it("reads the defaults back from config.json when the daemon starts and shows a blocked one", async () => {
    writeFileSync(join(dir, "config.json"), JSON.stringify({
      runtimes: { disabled: ["claude"], defaults: { executor: { runtime: "claude", model: "opus", effort: "high" }, reviewer: { runtime: "nope" } } },
    }));
    const env: Record<string, string | undefined> = {};
    const settings = new RuntimeSettings({ dataDir: dir, env });
    expect(JSON.parse(env.PLC_DEFAULT_EXECUTOR!)).toEqual({ runtime: "claude", model: "opus", effort: "high" });
    expect(env.PLC_DEFAULT_REVIEWER).toBeUndefined();
    expect(settings.agentDefaults()).toEqual([
      { role: "executor", value: { runtime: "claude", model: "opus", effort: "high" }, blocked: expect.stringMatching(/停用了 Claude Code/), setBy: null },
      { role: "reviewer", value: null, blocked: null, setBy: null },
    ]);
    settings.close();
  });

  it("serves the settings page through the same operation", async () => {
    daemon = await startDaemon({ dataDir: dir, dbPath, sessionFactory: sessionFactory() as any, gatewayPort: 0, log: () => {} });
    const owner = createLoopbackBinding(db, { name: "test-web" });
    const post = async (path: string, input: Record<string, unknown> = {}) => {
      const response = await fetch(`http://127.0.0.1:${daemon!.pairedPort}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${owner.accessToken}`, "content-type": "application/json" },
        body: JSON.stringify({ input }),
      });
      return { status: response.status, body: await response.json() as any };
    };
    expect((await post("/v1/actions/agent_default/executor/set", { runtime: "claude", model: "opus" })).status).toBe(200);
    expect(config().runtimes).toMatchObject({ defaults: { executor: { runtime: "claude", model: "opus" } }, defaultsBy: { executor: { by: "user" } } });
    expect(JSON.parse(process.env.PLC_DEFAULT_EXECUTOR!)).toMatchObject({ runtime: "claude", model: "opus" });
    expect((await post("/v1/actions/agent_default/executor/clear")).status).toBe(200);
    expect(process.env.PLC_DEFAULT_EXECUTOR).toBeUndefined();
    expect((await post("/v1/actions/agent_default/nobody/clear")).status).toBe(404);
  });
});
