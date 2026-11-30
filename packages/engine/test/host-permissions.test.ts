// 工单 #541：macOS 的「本地网络」和「其他 App 的数据」保护拦住后台服务时，查得出是哪一项。
// 现象（2026-11-25）：连局域网网关报 No route to host（EHOSTUNREACH），读 Chrome 的资料目录报 EPERM，get_runtime_health
// 什么也看不出来。这里用假的探测，核对判断的边界。
import { afterEach, describe, expect, it } from "vitest";
import {
  checkAppData, checkHostPermissions, checkLocalNetwork, hostPermissionAdvice, hostPermissions, parseDefaultGateway,
  resetHostPermissionsForTests, type HostPermissionProbes,
} from "../src/host-permissions.js";

const HOME = "/Users/alice";
const SUPPORT = `${HOME}/Library/Application Support`;

function probes(o: {
  platform?: string;
  gateway?: string | null;
  connect?: Record<number, string>;
  dirs?: Record<string, string[] | { errno: string }>;
} = {}): HostPermissionProbes & { connects: string[] } {
  const connects: string[] = [];
  return {
    connects,
    platform: o.platform ?? "darwin",
    home: HOME,
    gateway: async () => (o.gateway === undefined ? "192.168.1.1" : o.gateway),
    connect: async (host, port) => {
      connects.push(`${host}:${port}`);
      return o.connect?.[port] ?? "ECONNREFUSED";
    },
    subdirectories: async (path) => o.dirs?.[path] ?? [],
  };
}

afterEach(() => resetHostPermissionsForTests());

describe("本地网络", () => {
  it("连网关马上报 EHOSTUNREACH：被拦", async () => {
    const p = probes({ connect: { 53: "EHOSTUNREACH" } });
    const check = await checkLocalNetwork(p);
    expect(check).toMatchObject({ id: "local_network", state: "denied" });
    expect(check.evidence).toContain("192.168.1.1:53 → EHOSTUNREACH");
    // 被拦时一个端口就够了，不再试别的。
    expect(p.connects).toEqual(["192.168.1.1:53"]);
  });

  it("被拒绝连接（ECONNREFUSED）说明到得了：没被拦", async () => {
    expect((await checkLocalNetwork(probes({ connect: { 53: "ECONNREFUSED" } }))).state).toBe("granted");
  });

  it("53 端口超时就试 80；都超时说不准", async () => {
    const p = probes({ connect: { 53: "TIMEOUT", 80: "TIMEOUT" } });
    expect((await checkLocalNetwork(p)).state).toBe("unknown");
    expect(p.connects).toEqual(["192.168.1.1:53", "192.168.1.1:80"]);
    expect((await checkLocalNetwork(probes({ connect: { 53: "TIMEOUT", 80: "CONNECTED" } }))).state).toBe("granted");
  });

  it("没有默认网关、不是 macOS：说不准，不试连", async () => {
    const offline = probes({ gateway: null });
    expect((await checkLocalNetwork(offline)).state).toBe("unknown");
    expect(offline.connects).toEqual([]);
    expect((await checkLocalNetwork(probes({ platform: "linux" }))).state).toBe("unknown");
  });
});

describe("其他 App 的数据", () => {
  it("第二层目录报 EPERM（Chrome 的资料目录）：被拦，写出是哪个目录", async () => {
    const check = await checkAppData(probes({
      dirs: {
        [SUPPORT]: ["Google", "Slack"],
        [`${SUPPORT}/Google`]: ["Chrome", "GoogleUpdater"],
        [`${SUPPORT}/Google/Chrome`]: { errno: "EPERM" },
        [`${SUPPORT}/Slack`]: ["Cache"],
      },
    }));
    expect(check).toMatchObject({ id: "app_data", state: "denied", blocked: ["Google/Chrome"] });
  });

  it("第一层目录报 EPERM 也算", async () => {
    const check = await checkAppData(probes({ dirs: { [SUPPORT]: ["Vault"], [`${SUPPORT}/Vault`]: { errno: "EPERM" } } }));
    expect(check.blocked).toEqual(["Vault"]);
  });

  it("普通文件权限不够（EACCES）不算被保护拦住", async () => {
    const check = await checkAppData(probes({ dirs: { [SUPPORT]: ["root-owned"], [`${SUPPORT}/root-owned`]: { errno: "EACCES" } } }));
    expect(check).toMatchObject({ state: "granted", blocked: [] });
  });

  it("macOS 自己的目录（通讯录、com.apple.*）另有保护，不算其他 App 的数据", async () => {
    const check = await checkAppData(probes({
      dirs: {
        [SUPPORT]: ["AddressBook", "Knowledge", "com.apple.sharedfilelist", "com.apple.avfoundation", "Firefox"],
        [`${SUPPORT}/AddressBook`]: { errno: "EPERM" },
        [`${SUPPORT}/Knowledge`]: { errno: "EPERM" },
        [`${SUPPORT}/com.apple.sharedfilelist`]: { errno: "EPERM" },
        [`${SUPPORT}/com.apple.avfoundation`]: ["Frecents"],
        [`${SUPPORT}/com.apple.avfoundation/Frecents`]: { errno: "EPERM" },
        [`${SUPPORT}/Firefox`]: { errno: "EPERM" },
      },
    }));
    expect(check.blocked).toEqual(["Firefox"]);
  });

  it("连 Application Support 都列不了：说不准", async () => {
    expect((await checkAppData(probes({ dirs: { [SUPPORT]: { errno: "EPERM" } } }))).state).toBe("unknown");
  });
});

describe("汇总、缓存和给 Lead 的话", () => {
  it("两项都查，缓存 5 分钟，refresh 重查", async () => {
    let calls = 0;
    const p = probes();
    const counting = { ...p, gateway: async () => { calls += 1; return "192.168.1.1"; } };
    let now = 1_000;
    const first = await hostPermissions({ probes: counting, now: () => now });
    expect(first.checks.map((c) => c.id)).toEqual(["local_network", "app_data"]);
    now += 60_000;
    await hostPermissions({ probes: counting, now: () => now });
    expect(calls).toBe(1);
    await hostPermissions({ probes: counting, now: () => now, refresh: true });
    expect(calls).toBe(2);
    now += 5 * 60_000;
    await hostPermissions({ probes: counting, now: () => now });
    expect(calls).toBe(3);
  });

  it("被拦时告诉 Lead 是哪一项、去哪里打开；没被拦时不说话", async () => {
    const result = await checkHostPermissions(probes({
      connect: { 53: "EHOSTUNREACH" },
      dirs: { [SUPPORT]: ["Google"], [`${SUPPORT}/Google`]: ["Chrome"], [`${SUPPORT}/Google/Chrome`]: { errno: "EPERM" } },
    }));
    const [network, data] = result.checks;
    expect(hostPermissionAdvice(network!, "Bytezard Lead")).toContain("隐私与安全性 → 本地网络");
    expect(hostPermissionAdvice(network!, "Bytezard Lead")).toContain("No route to host");
    // 打开开关以后要重启后台服务；旧的 lead-agent 条目可以删（工单 #541）。
    // The App-registered service first, then the old plist's job (#541).
    expect(hostPermissionAdvice(network!, "Bytezard Lead"))
      .toContain("launchctl kickstart -k gui/$(id -u)/com.bytezard.plc.service 2>/dev/null || launchctl kickstart -k gui/$(id -u)/com.bytezard.plc.supervisor");
    expect(hostPermissionAdvice(network!, "Bytezard Lead")).toContain("lead-agent");
    expect(hostPermissionAdvice(data!, "Bytezard Lead")).toContain("--browserUrl");
    expect(hostPermissionAdvice(data!, "Bytezard Lead")).toContain("Google/Chrome");
    expect(hostPermissionAdvice(data!, "Bytezard Lead")).toContain("完全磁盘访问权限");
    expect(hostPermissionAdvice({ id: "local_network", state: "granted", evidence: "", blocked: [] }, "Bytezard Lead")).toBeNull();
  });
});

describe("默认网关", () => {
  it("优先 en* 网卡上的网关：连着 VPN 时第一条默认路由走 utun", () => {
    const netstat = [
      "Routing tables",
      "",
      "Internet:",
      "Destination        Gateway            Flags               Netif Expire",
      "default            10.8.0.1           UGScg               utun4",
      "default            192.168.50.1         UGScIg                en0",
      "127                127.0.0.1          UCS                   lo0",
    ].join("\n");
    expect(parseDefaultGateway(netstat)).toBe("192.168.50.1");
  });

  it("只有 link# 网关或者没有默认路由：null", () => {
    expect(parseDefaultGateway("default            link#22            UCSIg               bridge0")).toBeNull();
    expect(parseDefaultGateway("")).toBeNull();
  });
});
