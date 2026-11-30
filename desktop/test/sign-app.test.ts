// 工单 #541：发版用固定的自签名证书签 App（desktop/scripts/sign-app.cjs）。不碰真的 keychain：命令换成假的。
import { createRequire } from "node:module";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const sign = require("../scripts/sign-app.cjs") as {
  signingPlan(env: Record<string, string>): { kind: string };
  firstIdentityHash(output: string): string | null;
  parseKeychainList(output: string): string[];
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

  // A fake `security` and `codesign` that keep the keychain search list like the real ones. On a clean CI Mac the list
  // holds only the login keychain; codesign fails when the release keychain is not on it (v1.16.3, 2026-11-30).
  function fakeTools(o: { codesignFails?: boolean } = {}) {
    const calls: string[][] = [];
    let searchList = ["/Users/runner/Library/Keychains/login.keychain-db"];
    let releaseKeychain = "";
    const exec = (file: string, args: string[]) => {
      calls.push([file, ...args]);
      const tool = file.split("/").at(-1);
      if (tool === "security" && args[0] === "create-keychain") releaseKeychain = args.at(-1)!;
      if (tool === "security" && args[0] === "list-keychains") {
        if (args.includes("-s")) {
          searchList = args.slice(args.indexOf("-s") + 1);
          return "";
        }
        return searchList.map((path) => `    "${path}"`).join("\n") + "\n";
      }
      if (tool === "security" && args[0] === "find-identity") return `  1) ${HASH} "Bytezard Lead Release Signing" (CSSMERR_TP_NOT_TRUSTED)`;
      if (tool === "codesign" && args[0] === "--force") {
        // Like codesign(1): the release keychain must be on the search list to build the certificate chain.
        if (o.codesignFails || !searchList.includes(releaseKeychain)) {
          throw Object.assign(new Error("Command failed"), { stderr: "error: The specified item could not be found in the keychain." });
        }
      }
      if (tool === "codesign" && args[0] === "-d") return 'designated => identifier "com.bytezard.plc" and certificate leaf = H"1bee"';
      return "";
    };
    return { exec, calls, searchList: () => searchList, releaseKeychain: () => releaseKeychain };
  }

  it("puts the release keychain on the search list while it signs, then restores the list and deletes the keychain", () => {
    const t = fakeTools();
    const requirement = sign.signWithCertificate("/out/Bytezard Lead.app", { kind: "sign", p12: "cDEy", password: "secret-pw" }, t.exec);
    expect(requirement).toContain("certificate leaf");
    const tools = t.calls.map((call) => `${call[0]!.split("/").at(-1)} ${call[1]}`);
    expect(tools).toEqual([
      "security create-keychain", "security set-keychain-settings", "security unlock-keychain",
      "security list-keychains", "security list-keychains", "security import", "security set-key-partition-list",
      "security find-identity", "codesign --force", "codesign --verify", "codesign -d",
      "security list-keychains", "security delete-keychain",
    ]);
    // While signing, the release keychain comes first and the login keychain stays on the list.
    const set = t.calls.find((call) => call[1] === "list-keychains" && call.includes("-s"))!;
    expect(set.slice(set.indexOf("-s") + 1)).toEqual([t.releaseKeychain(), "/Users/runner/Library/Keychains/login.keychain-db"]);
    expect(t.calls.find((call) => call[1] === "--force")).toEqual(
      ["/usr/bin/codesign", "--force", "--deep", "--sign", HASH, "--keychain", t.releaseKeychain(), "/out/Bytezard Lead.app"],
    );
    expect(t.searchList()).toEqual(["/Users/runner/Library/Keychains/login.keychain-db"]);
    // The password and the certificate never reach codesign or the search list.
    expect(t.calls.filter((call) => call[1] !== "import").flat().join(" ")).not.toContain("secret-pw");
  });

  it("says what was in the keychain when codesign fails, and still restores the list and deletes the keychain", () => {
    const t = fakeTools({ codesignFails: true });
    expect(() => sign.signWithCertificate("/out/Bytezard Lead.app", { kind: "sign", p12: "cDEy", password: "pw" }, t.exec))
      .toThrow(/codesign failed: error: The specified item could not be found in the keychain\.[\s\S]*Bytezard Lead Release Signing[\s\S]*keychain search list: .*release\.keychain-db/);
    expect(t.searchList()).toEqual(["/Users/runner/Library/Keychains/login.keychain-db"]);
    expect(t.calls.at(-1)![1]).toBe("delete-keychain");
  });

  it("reads the keychain search list that security prints", () => {
    expect(sign.parseKeychainList('    "/Users/alice/Library/Keychains/login.keychain-db"\n    "/Library/Keychains/System.keychain"\n'))
      .toEqual(["/Users/alice/Library/Keychains/login.keychain-db", "/Library/Keychains/System.keychain"]);
    expect(sign.parseKeychainList("")).toEqual([]);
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
