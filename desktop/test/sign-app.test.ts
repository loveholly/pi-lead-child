// 工单 #541：发版用固定的自签名证书签 App（desktop/scripts/sign-app.cjs）。不碰真的 keychain：命令换成假的。
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const sign = require("../scripts/sign-app.cjs") as {
  signingPlan(env: Record<string, string>): { kind: string };
  firstIdentityHash(output: string): string | null;
  signWithCertificate(app: string, plan: { kind: "sign"; p12: string; password: string }, exec: (file: string, args: string[]) => string): string;
  (context: unknown): Promise<void>;
};

const HASH = "1BEEA93B3586A0B970D49120B597E29DCF175255";

describe("sign-app", () => {
  it("signs when the certificate is set, fails when a release requires it, and stays ad-hoc otherwise", () => {
    expect(sign.signingPlan({ BYTEZARD_CODESIGN_P12_BASE64: "cDEy", BYTEZARD_CODESIGN_PASSWORD: "pw" })).toMatchObject({ kind: "sign" });
    expect(sign.signingPlan({ BYTEZARD_REQUIRE_CODESIGN: "1" })).toEqual({ kind: "missing" });
    expect(sign.signingPlan({ BYTEZARD_CODESIGN_P12_BASE64: "cDEy" })).toEqual({ kind: "adhoc" });
  });

  it("finds the identity of an untrusted self-signed certificate", () => {
    const output = `\nPolicy: Code Signing\n  Matching identities\n  1) ${HASH} "Bytezard Lead Release Signing" (CSSMERR_TP_NOT_TRUSTED)\n     1 identities found\n`;
    expect(sign.firstIdentityHash(output)).toBe(HASH);
    expect(sign.firstIdentityHash("     0 identities found")).toBeNull();
  });

  it("imports into a temporary keychain, signs by fingerprint, verifies, and always deletes the keychain", () => {
    const calls: string[][] = [];
    const exec = (file: string, args: string[]) => {
      calls.push([file, ...args]);
      if (args[0] === "find-identity") return `  1) ${HASH} "Bytezard Lead Release Signing"`;
      if (args[0] === "-d") return 'designated => identifier "com.bytezard.plc" and certificate leaf = H"1bee"';
      return "";
    };
    const requirement = sign.signWithCertificate("/out/Bytezard Lead.app", { kind: "sign", p12: "cDEy", password: "secret-pw" }, exec);
    expect(requirement).toContain("certificate leaf");
    const tools = calls.map((call) => `${call[0]!.split("/").at(-1)} ${call[1]}`);
    expect(tools).toEqual([
      "security create-keychain", "security set-keychain-settings", "security unlock-keychain", "security import",
      "security set-key-partition-list", "security find-identity", "codesign --force", "codesign --verify", "codesign -d",
      "security delete-keychain",
    ]);
    expect(calls.find((call) => call[1] === "--force")).toEqual(
      ["/usr/bin/codesign", "--force", "--deep", "--sign", HASH, "--keychain", expect.stringContaining("bytezard-sign-"), "/out/Bytezard Lead.app"],
    );
  });

  it("deletes the keychain when signing fails", () => {
    const calls: string[] = [];
    const exec = (file: string, args: string[]) => {
      calls.push(args[0]!);
      if (args[0] === "find-identity") return "     0 identities found";
      return "";
    };
    expect(() => sign.signWithCertificate("/out/Bytezard Lead.app", { kind: "sign", p12: "cDEy", password: "pw" }, exec))
      .toThrow("no code signing identity");
    expect(calls.at(-1)).toBe("delete-keychain");
  });
});
