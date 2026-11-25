// GET /v1/host/permissions（工单 #541）：设置页读 macOS 的「本地网络」「其他 App 的数据」两项保护有没有拦住后台服务。
// 网关是真的，探测换成假的。核对：要 tickets:view；回的形状过得了协议的严格校验；?refresh=1 传给探测。
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Value } from "typebox/value";
import { tempDir } from "@pi-lead-child/core/testing";
import { HostPermissionsResponseSchema } from "@pi-lead-child/protocol";
import { createLoopbackBinding, openDb, type Db } from "@pi-lead-child/store";
import { startPairedServer } from "../src/paired-server.js";

let db: Db;
const servers: Array<{ close(): Promise<void> }> = [];

beforeEach(() => {
  db = openDb(join(tempDir("plc-host-permissions-routes-"), "plc.db"));
});

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  db.close();
});

describe("GET /v1/host/permissions", () => {
  it("回两项保护的状态，refresh=1 时重新试", async () => {
    const refreshes: boolean[] = [];
    const server = await startPairedServer({
      db,
      hello: () => ({}),
      chat: () => "started",
      addClient: () => () => {},
      log: () => {},
      hostPermissions: async (refresh: boolean) => {
        refreshes.push(refresh);
        return {
          platform: "darwin",
          checkedAt: "2026-11-25T09:00:00.000Z",
          checks: [
            { id: "local_network", state: "denied", evidence: "connect 192.168.1.1:53 → EHOSTUNREACH", blocked: [] },
            { id: "app_data", state: "denied", evidence: "EPERM on 1 folder(s)", blocked: ["Google/Chrome"] },
          ],
        };
      },
    } as never, { port: 0 });
    servers.push(server);
    const reader = createLoopbackBinding(db, { name: "只读", scopes: ["tickets:view"] });
    const get = async (path: string, token?: string) => {
      const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
      return { status: response.status, body: await response.json() as any };
    };

    expect((await get("/v1/host/permissions")).status).toBe(401);
    const first = await get("/v1/host/permissions", reader.accessToken);
    expect(first.status).toBe(200);
    expect(Value.Check(HostPermissionsResponseSchema, first.body)).toBe(true);
    expect(first.body.hostPermissions).toMatchObject({
      program: "Bytezard Lead",
      checks: [{ id: "local_network", state: "denied" }, { id: "app_data", blocked: ["Google/Chrome"] }],
    });
    await get("/v1/host/permissions?refresh=1", reader.accessToken);
    expect(refreshes).toEqual([false, true]);
  });
});
