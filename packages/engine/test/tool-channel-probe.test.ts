// 工单 #694：tool_channel_unavailable 的重检要真的起一次 plc 的 MCP 服务器。以前探针只跑 CLI 的版本和登录检查，
// 通道起不来也照样通过。这里用真实的 plc MCP 服务器和几个起不来的假服务器检查探针。
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { probeToolChannel } from "../src/pipeline/tool-channel-probe.js";

// 用 node --import tsx 跑源码：tsx 的命令行要开一个本地 socket，有的沙箱不让开。
const REAL_SERVER = {
  command: process.execPath,
  args: ["--import", "tsx", resolve("packages/engine/src/agent-tools/mcp-server.ts")],
};
const script = (source: string) => ({ command: process.execPath, args: ["-e", source] });

describe("the plc tool channel probe", () => {
  it("passes when the real plc MCP server answers initialize and lists its tools", async () => {
    const result = await probeToolChannel({ server: REAL_SERVER, timeoutMs: 20_000 });
    expect(result).toMatchObject({ ok: true, detail: null });
  }, 30_000);

  it("fails when the server never answers within the limit", async () => {
    const result = await probeToolChannel({ server: script("setInterval(() => {}, 1000)"), timeoutMs: 300 });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("没有回 initialize");
  });

  it("fails when the server exits before it answers, with its last stderr line", async () => {
    const result = await probeToolChannel({
      server: script("process.stderr.write('mcp-server: PLC_DB is required\\n'); process.exit(2)"),
    });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("退出码 2");
    expect(result.detail).toContain("PLC_DB is required");
  });

  it("fails when the command cannot be started", async () => {
    const result = await probeToolChannel({ server: { command: "/nonexistent/plc-mcp-server", args: [] } });
    expect(result.ok).toBe(false);
    expect(result.detail).toContain("起不来");
  });

  it("stops the server when the daemon aborts the probe", async () => {
    const controller = new AbortController();
    const pending = probeToolChannel({ server: script("setInterval(() => {}, 1000)"), signal: controller.signal });
    controller.abort();
    expect(await pending).toMatchObject({ ok: false, detail: "探针被中止" });
  });
});
