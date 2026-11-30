// 工单 #541：desktop-install 经 App 注册后台服务。两边按行说 JSON（app-service-link.ts）。
import { describe, expect, it, vi } from "vitest";
import { appServiceLink, LEGACY_TCC_IDENTIFIERS, resetLegacyPrivacy } from "../src/deploy/app-service-link.js";

function link(timeoutMs?: number) {
  const written: Array<Record<string, unknown>> = [];
  let listener: (line: string) => void = () => {};
  const service = appServiceLink({
    write: (line) => written.push(JSON.parse(line) as Record<string, unknown>),
    onLine: (next) => { listener = next; },
    ...(timeoutMs ? { timeoutMs } : {}),
  });
  return { service, written, reply: (line: string) => listener(line) };
}

describe("appServiceLink", () => {
  it("asks the App and resolves with the status it answers for the same request", async () => {
    const l = link();
    const register = l.service.register();
    const status = l.service.status();
    expect(l.written).toEqual([
      { request: "app_service", id: 1, action: "register" },
      { request: "app_service", id: 2, action: "status" },
    ]);
    l.reply("not json");
    l.reply(JSON.stringify({ step: "launchd", state: "running", message: "x" }));
    l.reply(JSON.stringify({ reply: "app_service", id: 2, ok: true, status: "requires_approval" }));
    l.reply(JSON.stringify({ reply: "app_service", id: 1, ok: true, status: "enabled" }));
    await expect(register).resolves.toBe("enabled");
    await expect(status).resolves.toBe("requires_approval");
  });

  it("rejects with the App's reason, an unknown status, or a missing answer", async () => {
    const l = link(20);
    const failed = l.service.register();
    l.reply(JSON.stringify({ reply: "app_service", id: 1, ok: false, error: "Operation not permitted" }));
    await expect(failed).rejects.toThrow("Operation not permitted");
    const odd = l.service.status();
    l.reply(JSON.stringify({ reply: "app_service", id: 2, ok: true, status: "maybe" }));
    await expect(odd).rejects.toThrow("did not register");
    await expect(l.service.unregister()).rejects.toThrow("did not answer the unregister request");
  });
});

describe("resetLegacyPrivacy", () => {
  it("resets every old identity with tccutil, passing arguments as an array, and skips the ones that fail", async () => {
    const run = vi.fn(async (_file: string, args: string[]) => {
      if (args[2] === "com.bytezard.plc.probe") throw new Error("No such bundle identifier");
    });
    expect(await resetLegacyPrivacy(run)).toEqual(["com.bytezard.plc.agent", "com.bytezard.plc.probe.bare"]);
    expect(run.mock.calls.map((call) => [call[0], ...call[1]])).toEqual(
      LEGACY_TCC_IDENTIFIERS.map((id) => ["/usr/bin/tccutil", "reset", "All", id]),
    );
  });
});
