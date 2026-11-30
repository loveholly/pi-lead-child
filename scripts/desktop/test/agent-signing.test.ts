// Ticket #541: the runtime's bin/lead-agent is signed with the release certificate too. When the App cannot register the
// background service and the install goes back to the plist (v1.16.3, 2026-11-30), launchd starts lead-agent itself and
// macOS knows it by its own signature; ad-hoc gave a new "lead-agent" entry in Local Network for every release.
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { adhocSign } from "@pi-lead-child/supervisor";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "@pi-lead-child/core/testing";
import { releaseAgentSigner, releaseMachOSigner, UNSIGNED_AGENT_WARNING, type SignApp } from "../lib/agent-signing.js";
import { machOFiles } from "../lib/pack.js";

const require = createRequire(import.meta.url);
const realSignApp = require("../../../desktop/scripts/sign-app.cjs") as SignApp;

describe("releaseAgentSigner", () => {
  it("signs lead-agent with the release certificate and its own identifier when the certificate is set", async () => {
    const signWithCertificate = vi.fn(() => "designated => …");
    const sign = releaseAgentSigner(
      { BYTEZARD_CODESIGN_P12_BASE64: "cDEy", BYTEZARD_CODESIGN_PASSWORD: "pw" },
      { signingPlan: realSignApp.signingPlan, signWithCertificate },
    );
    await sign("/out/runtime/bin/.lead-agent.partial", "com.bytezard.plc.agent");
    expect(signWithCertificate).toHaveBeenCalledWith(
      "/out/runtime/bin/.lead-agent.partial", { kind: "sign", p12: "cDEy", password: "pw" }, undefined, { identifier: "com.bytezard.plc.agent" },
    );
  });

  it("fails when a release requires the certificate and it is missing", () => {
    expect(() => releaseAgentSigner({ BYTEZARD_REQUIRE_CODESIGN: "1" }, realSignApp)).toThrow(/BYTEZARD_REQUIRE_CODESIGN=1/);
  });

  it("stays ad-hoc with a warning on a local build without the certificate", () => {
    const warn = vi.fn();
    expect(releaseAgentSigner({}, realSignApp, warn)).toBe(adhocSign);
    expect(warn).toHaveBeenCalledWith(UNSIGNED_AGENT_WARNING);
  });

  it("passes the identifier to codesign", () => {
    const calls: string[][] = [];
    const exec = (file: string, args: string[]) => {
      calls.push([file, ...args]);
      if (args[0] === "list-keychains" && !args.includes("-s")) return '    "/Users/runner/Library/Keychains/login.keychain-db"\n';
      if (args[0] === "find-identity") return '  1) 1BEEA93B3586A0B970D49120B597E29DCF175255 "Bytezard Lead Release Signing"';
      return "";
    };
    (realSignApp.signWithCertificate as (...args: unknown[]) => string)(
      "/out/lead-agent", { kind: "sign", p12: "cDEy", password: "pw" }, exec, { identifier: "com.bytezard.plc.agent" },
    );
    const codesign = calls.find((call) => call[1] === "--force")!;
    expect(codesign.slice(-3)).toEqual(["--identifier", "com.bytezard.plc.agent", "/out/lead-agent"]);
  });
});

// Fairy 2026-11-30: every binary in the runtime is signed with the release certificate, not only bin/lead-agent.
describe("the other Mach-O files in the runtime", () => {
  it("finds every Mach-O file, skips lead-agent and the symlinks to it, and ignores scripts and data", () => {
    const dir = tempDir("plc-macho-");
    const macho64 = Buffer.from("cffaedfe0c000001", "hex");
    const fat = Buffer.from("cafebabe00000002", "hex");
    mkdirSync(join(dir, "bin"), { recursive: true });
    mkdirSync(join(dir, "node_modules", "better-sqlite3", "build", "Release"), { recursive: true });
    mkdirSync(join(dir, "node_modules", "pi-tui", "native"), { recursive: true });
    writeFileSync(join(dir, "bin", "lead-agent"), macho64);
    symlinkSync("lead-agent", join(dir, "bin", "node"));
    writeFileSync(join(dir, "bin", "plc"), "#!/bin/sh\nexec node\n");
    writeFileSync(join(dir, "node_modules", "better-sqlite3", "build", "Release", "better_sqlite3.node"), macho64);
    writeFileSync(join(dir, "node_modules", "pi-tui", "native", "darwin-platform.node"), fat);
    writeFileSync(join(dir, "node_modules", "pi-tui", "index.js"), "module.exports = 1;\n");
    writeFileSync(join(dir, "tiny"), "ab");
    expect(machOFiles(dir, ["bin/lead-agent"])).toEqual([
      "node_modules/better-sqlite3/build/Release/better_sqlite3.node",
      "node_modules/pi-tui/native/darwin-platform.node",
    ]);
  });

  it("signs them with the release certificate when it is set, and leaves them alone without it", async () => {
    const signWithCertificate = vi.fn(() => "");
    const signer = releaseMachOSigner(
      { BYTEZARD_CODESIGN_P12_BASE64: "cDEy", BYTEZARD_CODESIGN_PASSWORD: "pw" },
      { signingPlan: realSignApp.signingPlan, signWithCertificate },
    )!;
    await signer("/out/runtime/node_modules/x.node");
    expect(signWithCertificate).toHaveBeenCalledWith("/out/runtime/node_modules/x.node", { kind: "sign", p12: "cDEy", password: "pw" });
    expect(releaseMachOSigner({}, realSignApp)).toBeUndefined();
  });
});
