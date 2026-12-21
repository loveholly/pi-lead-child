// 判定边界上的小单元：保险库的 AAD 绑定、WWW-Authenticate 的解析、资源元数据的冒充检查、PKCE、SSE 响应、账号名。
import { randomBytes } from "node:crypto";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { Vault, connectionSecretAad, fileKeySource } from "../src/vault.js";
import { discover, parseBearerChallenge, requestedScope, OAuthError } from "../src/oauth.js";
import { McpHttpClient } from "../src/mcp-client.js";
import { backoffMs, pickAccount } from "../src/hub.js";
import { loadConnectionsConfig, normalizeCustomServerUrl, serverUrlIdentity, serverUrlLabel } from "../src/catalog.js";
import { FakeVendor } from "../testing/fake-vendor.js";

describe("the vault", () => {
  it("opens only with the same row and version it was sealed for", () => {
    const vault = new Vault(randomBytes(32));
    const sealed = vault.seal({ accessToken: "secret" }, connectionSecretAad(1, 2));
    expect(vault.open(sealed, connectionSecretAad(1, 2))).toEqual({ accessToken: "secret" });
    expect(() => vault.open(sealed, connectionSecretAad(1, 1))).toThrow();
    expect(() => vault.open(sealed, connectionSecretAad(2, 2))).toThrow();
    expect(() => new Vault(randomBytes(32)).open(sealed, connectionSecretAad(1, 2))).toThrow();
  });

  it("keeps a file key at mode 0600 and returns the same key next time", () => {
    const path = join(tempDir("plc-vault-"), "keys", "connections.key");
    const first = fileKeySource(path).load();
    expect(fileKeySource(path).load().equals(first)).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  // 工单 #817：Linux 上 bubblewrap 给不存在的禁写路径建的空占位一直留着。空的密钥文件当成还没建，写进同一个文件。
  it("treats an empty key file as not created yet and writes the key into it", () => {
    const path = join(tempDir("plc-vault-"), "connections.key");
    writeFileSync(path, "");
    const first = fileKeySource(path).load();
    expect(first.length).toBe(32);
    expect(readFileSync(path, "utf8")).toBe(first.toString("hex"));
    expect(fileKeySource(path).load().equals(first)).toBe(true);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});

describe("OAuth discovery", () => {
  it("parses the resource metadata URL, scope and error from a Bearer challenge", () => {
    expect(parseBearerChallenge('Bearer resource_metadata="https://x.test/.well-known/oauth-protected-resource", scope="a b", error="insufficient_scope"'))
      .toEqual({ resourceMetadata: "https://x.test/.well-known/oauth-protected-resource", scope: "a b", error: "insufficient_scope" });
    expect(parseBearerChallenge("Basic realm=x")).toEqual({ resourceMetadata: null, scope: null, error: null });
  });

  it("rejects resource metadata that names a different resource", async () => {
    const vendor = new FakeVendor(() => Date.now());
    const fetchImpl: typeof vendor.fetch = async (input, init) => {
      if (input.includes("oauth-protected-resource")) {
        return new Response(JSON.stringify({ resource: "https://other.test/mcp", authorization_servers: [vendor.issuer] }), { status: 200 });
      }
      return vendor.fetch(input, init);
    };
    await expect(discover(fetchImpl, vendor.mcpUrl)).rejects.toThrow(/not https:\/\/mcp.fake.test\/mcp/);
  });

  it("finds the metadata of an issuer with a path at the RFC 8414 address", async () => {
    const vendor = new FakeVendor(() => Date.now(), { issuer: "https://auth.fake.test/tenant-1" });
    const discovery = await discover(vendor.fetch, vendor.mcpUrl);
    expect(discovery.server).toMatchObject({ issuer: "https://auth.fake.test/tenant-1", token_endpoint: "https://auth.fake.test/tenant-1/token" });
  });

  it("asks for the challenge scope plus offline_access", async () => {
    const vendor = new FakeVendor(() => Date.now());
    const discovery = await discover(vendor.fetch, vendor.mcpUrl);
    expect(requestedScope(discovery)).toBe("read write offline_access");
  });

  it("refuses plain HTTP to anything but loopback", async () => {
    await expect(discover(async () => new Response(null), "http://mcp.example.test/mcp")).rejects.toBeInstanceOf(OAuthError);
  });
});

describe("the MCP client", () => {
  it("reads the reply out of an SSE stream and skips notifications", async () => {
    const vendor = new FakeVendor(() => Date.now(), { sse: true });
    vendor.access.set("token", { expiresAt: Number.MAX_SAFE_INTEGER, grant: { id: "g", clientId: "c", revoked: false } });
    const client = new McpHttpClient({ url: vendor.mcpUrl, fetch: vendor.fetch, token: async () => "token" });
    expect((await client.listTools()).map((tool) => tool.name)).toEqual(["search_pages", "update_page", "get_self"]);
    expect((await client.callTool("search_pages", { query: "x" })).content[0]).toMatchObject({ type: "text" });
    expect(vendor.calls.map((call) => call.method)).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call"]);
  });
});

describe("small rules", () => {
  it("backs off from 15 s, doubling, up to 5 min", () => {
    expect([1, 2, 3, 5, 9].map(backoffMs)).toEqual([15_000, 30_000, 60_000, 240_000, 300_000]);
  });

  it("picks an account name from a whoami result", () => {
    expect(pickAccount(JSON.stringify({ user: { name: "You", email: "you@acme.test" } }))).toBe("you@acme.test");
    expect(pickAccount(JSON.stringify({ login: "octo" }))).toBe("@octo");
    expect(pickAccount("Signed in as you@acme.test")).toBe("you@acme.test");
    expect(pickAccount("nothing here")).toBeNull();
  });

  it("accepts only HTTPS custom servers", () => {
    expect(normalizeCustomServerUrl(" https://mcp.example.com/mcp#x ")).toBe("https://mcp.example.com/mcp");
    // 工单 #658：比较同一个服务器时，末尾斜杠、主机名大小写、默认端口、查询参数顺序都不算区别；路径不同算不同的服务器。
    const same = serverUrlIdentity("https://mcp.example.com/mcp?a=1&b=2");
    for (const variant of ["https://mcp.example.com/mcp/?b=2&a=1", "https://MCP.example.com:443/mcp?a=1&b=2#x"]) {
      expect(serverUrlIdentity(variant)).toBe(same);
    }
    expect(serverUrlIdentity("https://mcp.example.com/other/mcp")).not.toBe(same);
    expect(serverUrlIdentity("stdio:npm:fake@1.0.0#abc")).toBe("stdio:npm:fake@1.0.0#abc");
    expect(serverUrlLabel("https://mcp.example.com/data/mcp/")).toBe("mcp.example.com/data/mcp");
    expect(serverUrlLabel("https://mcp.example.com/")).toBe("mcp.example.com");
    expect(() => normalizeCustomServerUrl("http://mcp.example.com/mcp")).toThrow(/https/);
    expect(() => normalizeCustomServerUrl("https://user:pw@mcp.example.com")).toThrow(/user name/);
    // 设置页显示这个错误：按用户选的语言写。
    expect(() => normalizeCustomServerUrl("https://user:pw@mcp.example.com", "zh")).toThrow(/用户名/);
    expect(() => normalizeCustomServerUrl("mcp.example.com", "zh")).toThrow("请输入一个完整的地址");
  });

  it("reads pre-registered client IDs from config.json and lets the environment win", () => {
    const dir = tempDir("plc-conn-config-");
    writeFileSync(join(dir, "config.json"), JSON.stringify({ connections: { slack: { clientId: "123.456" } } }));
    expect(loadConnectionsConfig(dir, {}).clients.slack).toEqual({ clientId: "123.456", secretName: "PLC_SLACK_CLIENT_SECRET" });
    expect(loadConnectionsConfig(dir, { PLC_SLACK_CLIENT_ID: "999.1" }).clients.slack?.clientId).toBe("999.1");
    expect(loadConnectionsConfig(dir, { PLC_GITHUB_CLIENT_ID: "bad id!" }).clients.github).toBeUndefined();
  });
});
