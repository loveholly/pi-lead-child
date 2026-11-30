// Ticket #541: `plc daemon identity` shows at a glance which way the background service runs, what launchd starts, how
// the App and lead-agent are signed, and what the last install did. The fakes replay what the user's Mac showed on
// 2026-11-30 after v1.16.3 fell back to the old plist, and what it shows once the App service runs.
import { describe, expect, it } from "vitest";
import { formatServiceIdentity, parseCodesign, parseLaunchctlPrint, serviceIdentity, type ServiceIdentityDeps } from "../src/deploy/service-identity.js";

const HOME = "/Users/alice";
const DATA = `${HOME}/Library/Application Support/Bytezard Lead`;
const APP = "/Applications/Bytezard Lead.app";
const LEGACY = `${HOME}/Library/LaunchAgents/com.bytezard.plc.supervisor.plist`;
const AGENT = `${DATA}/runtime/versions/1.16.3/bin/lead-agent`;

const appSigned = [
  "Executable=/Applications/Bytezard Lead.app/Contents/MacOS/Bytezard Lead",
  "Identifier=com.bytezard.plc",
  "Authority=Bytezard Lead Release Signing",
  "TeamIdentifier=not set",
].join("\n");
const appRequirement = 'designated => identifier "com.bytezard.plc" and certificate leaf = H"81968be2e56eedd3069983fb4c4e052a819110e8"';

function deps(o: { appLoaded: boolean; legacyLoaded: boolean; legacyFile: boolean; agentAdhoc: boolean; launchd: object }): ServiceIdentityDeps {
  const files = new Map<string, string>([
    [`${DATA}/runtime/install-state.json`, JSON.stringify({ installedVersion: "1.16.3", steps: { launchd: o.launchd } })],
  ]);
  const present = new Set([APP, `${APP}/Contents/Library/LaunchAgents/com.bytezard.plc.service.plist`, AGENT, ...(o.legacyFile ? [LEGACY] : [])]);
  return {
    uid: 501, home: HOME, dataDir: DATA, appPath: APP, legacyPlistPath: LEGACY,
    launchctl: async (args) => {
      const label = args[1]!.split("/").at(-1);
      if (label === "com.bytezard.plc.service" && o.appLoaded) return { ok: true, out: `\tpid = 4242\n\tprogram = ${APP}/Contents/MacOS/Bytezard Lead\n` };
      if (label === "com.bytezard.plc.supervisor" && o.legacyLoaded) {
        return { ok: true, out: `\tpid = 37929\n\tprogram = ${DATA}/runtime/current/bin/Bytezard Lead\n` };
      }
      return { ok: false, out: "Could not find service" };
    },
    run: async (file, args) => {
      if (file.endsWith("plutil")) return "Bytezard Lead runs commands for you that connect to devices on your local network.\n";
      const path = args.at(-1);
      if (path === APP) return args[1] === "-r-" ? appRequirement : appSigned;
      if (o.agentAdhoc) {
        return args[1] === "-r-"
          ? 'designated => cdhash H"5d7a9c0d"'
          : `Executable=${AGENT}\nIdentifier=com.bytezard.plc.agent\nSignature=adhoc\nTeamIdentifier=not set`;
      }
      return args[1] === "-r-"
        ? 'designated => identifier "com.bytezard.plc.agent" and certificate leaf = H"81968be2"'
        : `Executable=${AGENT}\nIdentifier=com.bytezard.plc.agent\nAuthority=Bytezard Lead Release Signing\nTeamIdentifier=not set`;
    },
    exists: (path) => present.has(path),
    readFile: (path) => files.get(path) ?? null,
    realpath: () => AGENT,
  };
}

describe("serviceIdentity", () => {
  it("shows the v1.16.3 state: the old plist runs an ad-hoc lead-agent, and the last install fell back, with the reason", async () => {
    const id = await serviceIdentity(deps({
      appLoaded: false, legacyLoaded: true, legacyFile: true, agentAdhoc: true,
      launchd: {
        state: "done", code: "app_service_fallback", at: "2026-11-30T08:44:27.836Z",
        message: "The background service could not move into the app, so it runs the earlier way: the background service was not registered (status: not_registered)",
      },
    }));
    expect(id.path).toBe("legacy_plist");
    expect(id.jobs).toEqual([
      { label: "com.bytezard.plc.service", loaded: false, pid: null, program: null },
      { label: "com.bytezard.plc.supervisor", loaded: true, pid: 37929, program: `${DATA}/runtime/current/bin/Bytezard Lead` },
    ]);
    expect(id.leadAgent).toMatchObject({ identifier: "com.bytezard.plc.agent", signature: "adhoc", authority: null, requirement: 'cdhash H"5d7a9c0d"' });
    expect(id.app).toMatchObject({ authority: "Bytezard Lead Release Signing", localNetworkUsage: true, servicePlist: true });
    const text = formatServiceIdentity(id, HOME);
    expect(text).toContain("path: legacy_plist — Old plist");
    expect(text).toContain("launchd com.bytezard.plc.supervisor: loaded, pid 37929, program ~/Library/Application Support/Bytezard Lead/runtime/current/bin/Bytezard Lead");
    expect(text).toContain("signature adhoc");
    expect(text).toContain("[app_service_fallback]");
    expect(text).not.toContain(HOME);
  });

  it("shows the App service and the release certificate on both the App and lead-agent", async () => {
    const id = await serviceIdentity(deps({
      appLoaded: true, legacyLoaded: false, legacyFile: false, agentAdhoc: false,
      launchd: { state: "done", message: "The background service now runs as part of the Bytezard Lead app.", at: "2026-12-01T02:00:00.000Z" },
    }));
    expect(id.path).toBe("app_service");
    expect(id.jobs[0]).toMatchObject({ loaded: true, pid: 4242, program: `${APP}/Contents/MacOS/Bytezard Lead` });
    expect(id.legacyPlist.present).toBe(false);
    expect(id.leadAgent).toMatchObject({ authority: "Bytezard Lead Release Signing", requirement: 'identifier "com.bytezard.plc.agent" and certificate leaf = H"81968be2"' });
    expect(formatServiceIdentity(id, HOME)).toContain('authority "Bytezard Lead Release Signing"');
  });

  it("reads launchctl print and codesign output", () => {
    expect(parseLaunchctlPrint("gui/501/x = {\n\tstate = running\n\tprogram = /a/b c\n\tpid = 12\n}")).toEqual({ pid: 12, program: "/a/b c" });
    expect(parseLaunchctlPrint("")).toEqual({ pid: null, program: null });
    expect(parseCodesign("/x", null).signature).toBe("unsigned or unreadable");
  });
});
