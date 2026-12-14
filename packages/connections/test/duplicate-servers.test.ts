// 同一个服务器只留一个连接（工单 #658）：
//   - add_remote（requestCustom）和设置页的添加（addCustom）按比较键认同一个服务器：地址只差末尾斜杠、主机名大小写、默认端口、
//     查询参数顺序时，用已有的那一行，不新建。
//   - 账本里已经有的重复行可以合并：旧 key 解析到保留的那一行，工具调用、等待照样能用；合并以后授权失效只提示一次。
//   - 同一台主机上路径不同的服务器不算重复，不合并；默认名字改成「主机名 + 路径」，分得清。
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import {
  connectionMergedInto, getConnection, getConnectionByServer, getLeadWait, listConnections, openDb, registerLeadWait, updateConnection,
  type Db,
} from "@pi-lead-child/store";
import { ConnectionHub, type ConnectionAttention, type ConnectionHubOptions } from "../src/hub.js";
import { Vault } from "../src/vault.js";
import { FakeVendor } from "../testing/fake-vendor.js";

const MINUTE = 60_000;
const REDIRECT = "http://127.0.0.1:47130/oauth/callback";
const OTHER = "https://mcp.fake.test/warehouse/mcp";

let clock: number;
let db: Db;
let vendor: FakeVendor;
let attention: ConnectionAttention[];

beforeEach(() => {
  clock = Date.parse("2026-12-14T03:00:00.000Z");
  db = openDb(join(tempDir("plc-dup-"), "plc.db"));
  vendor = new FakeVendor(() => clock);
  vendor.addResource(OTHER, ["warehouse:use"]);
  attention = [];
});

const key = randomBytes(32);

function hub(overrides: Partial<ConnectionHubOptions> = {}): ConnectionHub {
  return new ConnectionHub({
    db, vault: new Vault(key), config: { clients: {} }, redirectUri: () => REDIRECT,
    fetch: vendor.fetch, now: () => clock, gh: { token: async () => null }, ghInstalled: () => false,
    onAttention: (event) => attention.push(event),
    ...overrides,
  });
}

async function connect(h: ConnectionHub, url: string): Promise<string> {
  const started = await h.addCustom(url);
  if (started.flow !== "browser") throw new Error("expected a browser flow");
  const callback = vendor.approve(started.authorizeUrl);
  await h.completeCallback({ ...callback, error: null, errorDescription: null });
  const row = getConnectionByServer(db, url);
  if (row?.status !== "connected") throw new Error("no connected row");
  return `custom-${row.id}`;
}

const customRows = () => listConnections(db).filter((row) => row.provider === "custom");

// 修复以前留下的重复行：照常连上第二个服务器，再把它的地址改成第一个服务器的另一种写法（只差末尾斜杠）。
async function legacyDuplicate(h: ConnectionHub, variant: string): Promise<string> {
  clock += MINUTE;
  const k = await connect(h, OTHER);
  db.prepare("UPDATE connections SET server_url = ?, label = ?, scopes = NULL WHERE id = ?").run(variant, "mcp.fake.test", Number(k.slice(7)));
  return k;
}

describe("adding the same server again", () => {
  it("add_remote reuses the row for every spelling of the same address", async () => {
    const h = hub();
    const first = await h.requestCustom(vendor.mcpUrl, { actor: "lead", reason: "the user asked" });
    expect(first).toMatchObject({ state: "needs_authorization", existing: false });

    for (const variant of ["https://mcp.fake.test/mcp/", "https://MCP.fake.test:443/mcp", "https://mcp.fake.test/mcp#tools"]) {
      const again = await h.requestCustom(variant, { actor: "lead", reason: "asked again" });
      expect(again.connection.key).toBe(first.connection.key);
    }
    expect(customRows()).toHaveLength(1);
    expect(customRows()[0]!.server_url).toBe(vendor.mcpUrl);
  });

  it("add_remote returns the connected row as already connected", async () => {
    const h = hub();
    const k = await connect(h, vendor.mcpUrl);
    const again = await h.requestCustom("https://mcp.fake.test/mcp/", { actor: "lead", reason: "asked again" });
    expect(again).toMatchObject({ state: "connected", existing: true, connection: { key: k } });
    expect(customRows()).toHaveLength(1);
  });

  it("the settings page re-authorizes the existing row instead of adding one", async () => {
    const h = hub();
    const k = await connect(h, vendor.mcpUrl);
    clock += MINUTE;
    const started = await h.addCustom("https://mcp.fake.test/mcp/");
    if (started.flow !== "browser") throw new Error("expected a browser flow");
    const callback = vendor.approve(started.authorizeUrl);
    await h.completeCallback({ ...callback, error: null, errorDescription: null });
    expect(customRows()).toHaveLength(1);
    expect(h.get(k)).toMatchObject({ key: k, state: "connected" });
  });

  it("keeps servers on one host with different paths apart, and tells them apart by name", async () => {
    const h = hub();
    const a = await h.requestCustom(vendor.mcpUrl, { actor: "lead", reason: "first" });
    const b = await h.requestCustom(OTHER, { actor: "lead", reason: "second" });
    expect(a.connection.key).not.toBe(b.connection.key);
    expect(h.mergeDuplicateConnections()).toEqual([]);
    expect(h.get(a.connection.key).label).toBe("mcp.fake.test/mcp");
    expect(h.get(b.connection.key).label).toBe("mcp.fake.test/warehouse/mcp");
  });
});

describe("merging duplicates that already exist", () => {
  it("keeps one row, and the old key still resolves and calls tools", async () => {
    const h = hub();
    const keep = await connect(h, vendor.mcpUrl);
    const dup = await legacyDuplicate(h, "https://mcp.fake.test/mcp/");
    // 重复的那一行授权失效了：留下能用的那一行。
    updateConnection(db, Number(dup.slice(7)), { status: "needs_reauth", failure_kind: "invalid_grant" });

    expect(h.mergeDuplicateConnections()).toEqual([{ from: dup, into: keep }]);
    expect(connectionMergedInto(db, Number(dup.slice(7)))).toBe(Number(keep.slice(7)));
    // 行没有删：地址、设置都还在，只是令牌清掉了、列表里不再显示。
    const merged = getConnection(db, Number(dup.slice(7)))!;
    expect(merged).toMatchObject({ server_url: "https://mcp.fake.test/mcp/", status: "disconnected", secret_cipher: null });
    expect(h.list().filter((item) => item.provider === "custom").map((item) => item.key)).toEqual([keep]);
    expect(h.get(dup)).toMatchObject({ key: keep, state: "connected" });
    const result = await h.callTool(dup, "search_pages", { query: "x" }, { role: "lead" });
    expect(result.isError).toBeFalsy();
    // 再跑一次不做任何事。
    expect(h.mergeDuplicateConnections()).toEqual([]);
    // 以后再加这个地址，用保留的那一行。
    const again = await h.requestCustom("https://mcp.fake.test/mcp/", { actor: "lead", reason: "again" });
    expect(again.connection.key).toBe(keep);
  });

  it("settles a wait on the old key at the merge, and later through the kept row", async () => {
    const h = hub();
    const keep = await connect(h, vendor.mcpUrl);
    const dup = await legacyDuplicate(h, "https://mcp.fake.test/mcp/");
    updateConnection(db, Number(dup.slice(7)), { status: "needs_reauth", failure_kind: "invalid_grant" });
    const before = registerLeadWait(db, { entityKey: `connection:${dup}`, note: "waiting for re-authorization", origin: "test" }).wait;

    h.mergeDuplicateConnections();
    expect(getLeadWait(db, before.id)).toMatchObject({ state: "satisfied" });

    // 合并以后在旧 key 上登记的等待：保留的那一行状态变了时了结。
    const after = registerLeadWait(db, { entityKey: `connection:${dup}`, note: "waiting again", origin: "test" }).wait;
    updateConnection(db, Number(keep.slice(7)), { status: "needs_reauth", failure_kind: "invalid_grant" });
    expect(getLeadWait(db, after.id)).toMatchObject({ state: "satisfied" });
  });

  it("asks for re-authorization once when the server's grant fails", async () => {
    const h = hub();
    await connect(h, vendor.mcpUrl);
    await legacyDuplicate(h, "https://mcp.fake.test/mcp/");
    h.mergeDuplicateConnections();

    vendor.revokeAll();
    clock += 59 * MINUTE;
    await h.tick();
    await h.tick();
    expect(attention.filter((event) => event.kind === "needs_reauth")).toHaveLength(1);
  });

  it("does not touch rows of different servers or local MCPs", async () => {
    const h = hub();
    const a = await connect(h, vendor.mcpUrl);
    clock += MINUTE;
    const b = await connect(h, OTHER);
    expect(h.mergeDuplicateConnections()).toEqual([]);
    expect(getConnectionByServer(db, vendor.mcpUrl)!.status).toBe("connected");
    expect(getConnectionByServer(db, OTHER)!.status).toBe("connected");
    expect([a, b]).toHaveLength(2);
  });
});

// 工单 #658：同一个授权服务器下的两个服务器一起失效时，hub 的通知带着授权服务器，daemon 据此合成一条说明、一条等待。
describe("servers that share an authorization server", () => {
  it("names the authorization server on each re-authorization notice", async () => {
    const h = hub();
    await connect(h, vendor.mcpUrl);
    clock += MINUTE;
    await connect(h, OTHER);
    vendor.revokeAll();
    clock += 59 * MINUTE;
    await h.tick();
    await h.tick();
    const notices = attention.filter((event) => event.kind === "needs_reauth");
    expect(notices).toHaveLength(2);
    expect(new Set(notices.map((event) => event.key)).size).toBe(2);
    expect(notices.every((event) => event.issuer === getConnectionByServer(db, OTHER)!.issuer && event.issuer)).toBe(true);
  });
});
