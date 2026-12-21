// 沙箱里的密钥和本机端口（2026-10-28）：用真的沙箱跑（macOS 和装了 bubblewrap 的 Linux，见下面的 supported）。
// 用户：「让它读不到真正的内容，但是当他调用某些工具要用到环境变量却又可以」。绑定了主机的密钥，沙箱里只是占位值
// （发往那个主机时沙箱的代理换成真值，这一步要连外网，在本机用 Claude Code 和 postman-echo.com 核实过）；
// 没绑定主机的，沙箱里没有。
import { createServer, type AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { sandboxPolicy, SANDBOX_SECRET_HOSTS_ENV } from "@pi-lead-child/core";
import { tempDir, realSandboxAvailable } from "@pi-lead-child/core/testing";
import { resetSandboxForTests, sandboxedBashOperations } from "../src/sandbox/bash.js";

// 用真的沙箱：macOS 上是 sandbox-exec，Linux 上是 bubblewrap（要 bubblewrap、socat 和 ripgrep，CI 的 ubuntu runner 装它们）。
// 在哪里跑见 core/testing 的 realSandboxAvailable（工单 #789）。
const supported = realSandboxAvailable;

async function run(ops: ReturnType<typeof sandboxedBashOperations>, command: string, cwd: string) {
  let output = "";
  const result = await ops.exec(command, cwd, { onData: (data) => { output += data.toString(); }, timeout: 30 });
  return { exitCode: result.exitCode, output: output.trim() };
}

describe.runIf(supported)("secrets and local ports in the sandbox", () => {
  afterEach(async () => {
    await resetSandboxForTests();
    delete process.env.PLC_SBX_DEMO_TOKEN;
    delete process.env.PLC_SBX_LOOSE_TOKEN;
  });

  it("shows a placeholder for a secret bound to a host and nothing for an unbound one", async () => {
    // sandbox-runtime 从本进程的环境读真值。
    process.env.PLC_SBX_DEMO_TOKEN = "real-demo-value-0123456789abcdef";
    process.env.PLC_SBX_LOOSE_TOKEN = "loose-demo-value-0123456789abcdef";
    const env = { ...process.env, [SANDBOX_SECRET_HOSTS_ENV]: "PLC_SBX_DEMO_TOKEN=example.com" };
    const dir = tempDir("plc-sbx-secret-");
    const ops = sandboxedBashOperations(() => sandboxPolicy({ role: "executor", writable: [dir], env }));
    const result = await run(ops, "echo \"bound=${PLC_SBX_DEMO_TOKEN:-none} loose=${PLC_SBX_LOOSE_TOKEN:-none}\"", dir);
    expect(result.exitCode).toBe(0);
    expect(result.output).not.toContain("real-demo-value");
    expect(result.output).not.toContain("bound=none");
    expect(result.output).toContain("loose=none");
  }, 90_000);

  it("lets an executor serve on a local port", async () => {
    const dir = tempDir("plc-sbx-port-");
    const ops = sandboxedBashOperations(() => sandboxPolicy({ role: "executor", writable: [dir], env: {} }));
    const result = await run(ops, LISTEN_AND_CONNECT, dir);
    expect(result.output).toContain("connected");
  }, 90_000);

  // 网关在本机端口上，本机网页能自动配对：Lead 的命令连不了本机端口。
  // macOS：sandbox-exec 不让 Lead 的命令在本机端口上监听和连接。
  // Linux：bubblewrap 给沙箱一个自己的网络命名空间，里面的 127.0.0.1 是沙箱自己的，在里面监听再连上去碰不到主机。
  // 要挡的是主机上的端口（网关）：主机这边监听，沙箱里连不上（工单 #789）。
  it("keeps Lead's commands off local ports", async () => {
    const dir = tempDir("plc-sbx-port-");
    const ops = sandboxedBashOperations(() => sandboxPolicy({ role: "lead", writable: [dir], env: {} }));
    if (process.platform === "linux") {
      const server = createServer((socket) => socket.end());
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const port = (server.address() as AddressInfo).port;
      try {
        const result = await run(ops, connectTo(port), dir);
        expect(result.output).toContain("connect failed");
        expect(result.output).not.toContain("connected");
      } finally {
        server.close();
      }
      return;
    }
    const result = await run(ops, LISTEN_AND_CONNECT, dir);
    expect(result.output).not.toContain("connected");
  }, 90_000);
});

// 在本机端口上监听，再连上去。成功时打印 connected。
const LISTEN_AND_CONNECT = `node -e '
const net = require("net");
const server = net.createServer((socket) => socket.end());
server.on("error", (error) => { console.log("listen failed: " + error.code); process.exit(0); });
server.listen(0, "127.0.0.1", () => {
  const client = net.connect(server.address().port, "127.0.0.1", () => { console.log("connected"); client.end(); server.close(); });
  client.on("error", (error) => { console.log("connect failed: " + error.code); server.close(); });
});'`;

// 连主机这边已经在监听的端口。连上时打印 connected。
function connectTo(port: number): string {
  return `node -e '
const client = require("net").connect(${port}, "127.0.0.1", () => { console.log("connected"); client.end(); });
client.on("error", (error) => console.log("connect failed: " + error.code));'`;
}
