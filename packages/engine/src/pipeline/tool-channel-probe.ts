// plc 工具通道的探针（工单 #694）。tool_channel_unavailable 的故障到了重检时间，CLI 的版本和登录检查看不出通道好没好：
// 12-14 那次故障就是这两条检查通过、到时间放行，通道其实一次也没验证过。
// 这里照 agent 的 CLI 那样起一次 plc 的 MCP 服务器，发 initialize 和 tools/list，限时等回复。都回了才算通过。
// 服务器走工具桥（PLC_AGENT_TOOL_SOCKET），所以不打开账本；工具桥只在 tools/call 时才连，探针不调工具，
// 那个 socket 地址不会被连接。
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { agentMcpServer } from "@pi-lead-child/core";

// 和 Claude Code 默认的 MCP 握手时限一样（30 秒）：探针在这段时间里连得上，真实的执行也连得上。
export const TOOL_CHANNEL_PROBE_TIMEOUT_MS = 30_000;
const MAX_STDERR = 2_000;

export interface ToolChannelServer {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface ToolChannelProbeResult {
  ok: boolean;
  // 不通过时的一句原因。
  detail: string | null;
  elapsedMs: number;
}

export type ToolChannelProbe = (signal: AbortSignal) => Promise<ToolChannelProbeResult>;

export function probeToolChannel(options: {
  server?: ToolChannelServer;
  timeoutMs?: number;
  signal?: AbortSignal;
} = {}): Promise<ToolChannelProbeResult> {
  const server: ToolChannelServer = options.server ?? agentMcpServer();
  const timeoutMs = options.timeoutMs ?? TOOL_CHANNEL_PROBE_TIMEOUT_MS;
  const started = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    let stderr = "";
    let buffer = "";
    const child = spawn(server.command, server.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        // 走工具桥时服务器不打开账本，这个路径只用来过它的参数检查，不会被创建。
        PLC_DB: join(tmpdir(), "plc-tool-channel-probe.db"),
        PLC_TICKET_ID: "1",
        PLC_ATTEMPT_ID: "1",
        PLC_AGENT_TOOL_SOCKET: join(tmpdir(), `plc-tool-channel-probe-${process.pid}.sock`),
        PLC_AGENT_TOOL_TOKEN: randomBytes(16).toString("hex"),
        ...(server.env ?? {}),
      },
    });
    const finish = (detail: string | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      child.stdout.removeAllListeners("data");
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      resolve({ ok: detail === null, detail, elapsedMs: Date.now() - started });
    };
    const withStderr = (text: string): string => {
      const tail = stderr.trim().split(/\r?\n/).at(-1) ?? "";
      return tail ? `${text}（stderr：${tail.slice(0, 200)}）` : text;
    };
    const onAbort = (): void => finish("探针被中止");
    const timer = setTimeout(
      () => finish(withStderr(`plc 的 MCP 服务器 ${Math.round(timeoutMs / 1000)} 秒内没有回 initialize 和 tools/list`)),
      timeoutMs,
    );
    if (options.signal?.aborted) {
      onAbort();
      return;
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const send = (message: unknown): void => {
      if (!child.stdin.writable) return;
      child.stdin.write(`${JSON.stringify(message)}\n`);
    };
    child.stdin.on("error", () => {});
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      stderr = `${stderr}${chunk}`.slice(-MAX_STDERR);
    });
    child.once("error", (error) => finish(`plc 的 MCP 服务器起不来：${error.message}`));
    child.once("close", (code, signal) => {
      finish(withStderr(`plc 的 MCP 服务器在回复前退出了（${signal ? `信号 ${signal}` : `退出码 ${code}`}）`));
    });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line) continue;
        let message: { id?: unknown; result?: { tools?: unknown }; error?: { message?: unknown } };
        try {
          message = JSON.parse(line);
        } catch {
          finish(`plc 的 MCP 服务器输出了不是 JSON 的一行：${line.slice(0, 120)}`);
          return;
        }
        if (message.error) {
          finish(`plc 的 MCP 服务器回了错误：${String(message.error.message ?? "unknown").slice(0, 200)}`);
          return;
        }
        if (message.id === 1) {
          send({ jsonrpc: "2.0", method: "notifications/initialized" });
          send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
        } else if (message.id === 2) {
          const tools = message.result?.tools;
          finish(Array.isArray(tools) && tools.length > 0 ? null : "plc 的 MCP 服务器没有列出任何工具");
          return;
        }
      }
    });
    send({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "plc-health-probe", version: "1.0.0" } },
    });
  });
}
