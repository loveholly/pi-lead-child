// 工单 #789：Linux 上常驻的 supervisor 是 systemd 的用户单元，等于 macOS 的 LaunchAgent。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import {
  installSystemdUnit, SYSTEMD_UNIT, systemdUnitContent, systemdUnitPath, systemdUnitStatus, systemdUserAvailable,
  systemdUserDir, uninstallSystemdUnit, type SystemctlRunner,
} from "../src/deploy/systemd.js";

function fakeSystemctl(answers: Record<string, { ok: boolean; out: string }> = {}) {
  const calls: string[] = [];
  const run: SystemctlRunner = async (args) => {
    calls.push(args.join(" "));
    return answers[args.join(" ")] ?? { ok: true, out: "" };
  };
  return { run, calls };
}

describe("systemdUnitContent", () => {
  const unit = systemdUnitContent({
    nodeBin: "/home/alice/.local/share/bytezard-lead/runtime/current/bin/lead-agent",
    entry: "/home/alice/.local/share/bytezard-lead/runtime/current/apps/daemon/dist/supervisor.mjs",
    cwd: "/home/alice/.local/share/bytezard-lead/runtime/current",
    logDir: "/home/alice/.local/share/bytezard-lead/logs",
  });

  it("keeps the supervisor alive like the LaunchAgent: start at login, restart after 30 seconds", () => {
    expect(unit).toContain('ExecStart="/home/alice/.local/share/bytezard-lead/runtime/current/bin/lead-agent" "/home/alice/.local/share/bytezard-lead/runtime/current/apps/daemon/dist/supervisor.mjs"');
    expect(unit).toContain("Restart=always");
    expect(unit).toContain("RestartSec=30");
    expect(unit).toContain("WantedBy=default.target");
    expect(unit).toContain("StandardOutput=append:/home/alice/.local/share/bytezard-lead/logs/supervisor.out.log");
    expect(unit).toContain("StandardError=append:/home/alice/.local/share/bytezard-lead/logs/supervisor.err.log");
  });

  // 停服务时只停 supervisor：它自己排空、停 daemon，执行者不跟着被杀，下一个 daemon 接管它们。
  it("stops only the supervisor process, and gives it time to drain", () => {
    expect(unit).toContain("KillMode=process");
    expect(unit).toContain("TimeoutStopSec=300");
  });

  it("escapes systemd specifiers, variables and quotes in paths, and refuses line breaks", () => {
    const odd = systemdUnitContent({ nodeBin: '/opt/a b/100%/$HOME/"q"/node', entry: "/e.mjs", cwd: "/opt/100%", logDir: "/l" });
    expect(odd).toContain('ExecStart="/opt/a b/100%%/$$HOME/\\"q\\"/node" "/e.mjs"');
    expect(odd).toContain("WorkingDirectory=/opt/100%%");
    expect(() => systemdUnitContent({ nodeBin: "/a\n[Service]", entry: "/e", cwd: "/c", logDir: "/l" })).toThrow(/line breaks/);
  });

  it("lives in $XDG_CONFIG_HOME/systemd/user, ~/.config/systemd/user without it", () => {
    expect(systemdUserDir({}, "/home/alice")).toBe("/home/alice/.config/systemd/user");
    expect(systemdUserDir({ XDG_CONFIG_HOME: "/cfg" }, "/home/alice")).toBe("/cfg/systemd/user");
    expect(systemdUnitPath({}, "/home/alice")).toBe(`/home/alice/.config/systemd/user/${SYSTEMD_UNIT}`);
  });
});

describe("installing and removing the unit", () => {
  it("writes the unit, reloads, enables and restarts it", async () => {
    const dir = tempDir("plc-systemd-");
    const path = join(dir, "systemd", "user", SYSTEMD_UNIT);
    const systemctl = fakeSystemctl();
    await installSystemdUnit(path, "[Unit]\n", systemctl.run);
    expect(readFileSync(path, "utf8")).toBe("[Unit]\n");
    expect(systemctl.calls).toEqual(["daemon-reload", `enable ${SYSTEMD_UNIT}`, `restart ${SYSTEMD_UNIT}`]);
  });

  it("fails with systemctl's own words when a step fails", async () => {
    const dir = tempDir("plc-systemd-fail-");
    const systemctl = fakeSystemctl({ [`restart ${SYSTEMD_UNIT}`]: { ok: false, out: "Job failed. See journalctl --user -xe" } });
    await expect(installSystemdUnit(join(dir, SYSTEMD_UNIT), "[Unit]\n", systemctl.run)).rejects.toThrow(/restart bytezard-lead.service 失败: Job failed/);
  });

  it("disables and removes the unit, also when it was not installed", async () => {
    const dir = tempDir("plc-systemd-rm-");
    const path = join(dir, SYSTEMD_UNIT);
    const systemctl = fakeSystemctl({ [`disable --now ${SYSTEMD_UNIT}`]: { ok: false, out: "Unit bytezard-lead.service does not exist." } });
    await installSystemdUnit(path, "[Unit]\n", fakeSystemctl().run);
    await uninstallSystemdUnit(path, systemctl.run);
    expect(existsSync(path)).toBe(false);
    expect(systemctl.calls).toEqual([`disable --now ${SYSTEMD_UNIT}`, "daemon-reload"]);
  });

  it("reports whether the unit runs and whether there is a systemd user instance", async () => {
    expect(await systemdUnitStatus(fakeSystemctl({ [`is-active ${SYSTEMD_UNIT}`]: { ok: true, out: "active" } }).run)).toBe("active");
    expect(await systemdUnitStatus(fakeSystemctl({ [`is-active ${SYSTEMD_UNIT}`]: { ok: false, out: "inactive" } }).run)).toBeNull();
    expect(await systemdUserAvailable(fakeSystemctl().run)).toEqual({ ok: true, reason: "" });
    expect(await systemdUserAvailable(fakeSystemctl({ "show-environment": { ok: false, out: "Failed to connect to bus: No medium found" } }).run))
      .toEqual({ ok: false, reason: "Failed to connect to bus: No medium found" });
  });
});
