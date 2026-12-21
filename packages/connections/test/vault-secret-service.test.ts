// 工单 #789：Linux 上保险库的密钥存在 Secret Service；没有时退回到 0600 的文件并提示。
// 密钥在哪里第一次新建时定下，记在标记文件里：之后读不到不会新建（新建的密钥解不开已有的密文）。
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import type { SecretLookup } from "@pi-lead-child/core";
import { secretServiceKeySource, secretServiceMarkerPath, type SecretServiceKeyDeps } from "../src/vault.js";

function fakeSecretService(available = true) {
  const items = new Map<string, string>();
  const notices: string[] = [];
  const calls = { lookup: 0, store: 0 };
  let failure: string | null = null;
  const key = (attributes: Record<string, string>) => JSON.stringify(Object.entries(attributes).sort());
  const deps: SecretServiceKeyDeps = {
    available: () => available,
    lookup: (attributes): SecretLookup => {
      calls.lookup += 1;
      if (failure) return { state: "error", message: failure };
      const value = items.get(key(attributes));
      return value === undefined ? { state: "missing" } : { state: "found", value };
    },
    store: (_label, attributes, value) => {
      calls.store += 1;
      if (failure) return failure;
      items.set(key(attributes), value);
      return null;
    },
    notice: (text) => notices.push(text),
  };
  return { deps, items, notices, calls, fail: (message: string | null) => { failure = message; } };
}

const noSealedData = { hasSealedData: () => false };

describe("the vault key on Linux", () => {
  it("creates the key in the Secret Service, marks it, and reads the same key again", () => {
    const dir = tempDir("plc-vault-ss-");
    const keyFile = join(dir, "connections.key");
    const service = fakeSecretService();
    const first = secretServiceKeySource(keyFile, noSealedData, service.deps, "alice").load();
    expect(first).toHaveLength(32);
    expect(service.items.size).toBe(1);
    expect(existsSync(keyFile)).toBe(false);
    expect(readFileSync(secretServiceMarkerPath(keyFile), "utf8").trim()).toBe("secret-service");
    const again = secretServiceKeySource(keyFile, noSealedData, service.deps, "alice").load();
    expect(again.equals(first)).toBe(true);
    expect(service.notices).toEqual([]);
  });

  it("falls back to a 0600 key file with a notice when there is no Secret Service", () => {
    const dir = tempDir("plc-vault-file-");
    const keyFile = join(dir, "connections.key");
    const service = fakeSecretService(false);
    const key = secretServiceKeySource(keyFile, noSealedData, service.deps, "alice").load();
    expect(key).toHaveLength(32);
    expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    expect(existsSync(secretServiceMarkerPath(keyFile))).toBe(false);
    expect(service.notices).toHaveLength(1);
    expect(service.notices[0]).toMatch(/no Secret Service/);
    // 以后一直用文件，不再问 Secret Service。
    const again = secretServiceKeySource(keyFile, noSealedData, fakeSecretService(true).deps, "alice").load();
    expect(again.equals(key)).toBe(true);
  });

  it("falls back to the file when the Secret Service refuses to store, and says why", () => {
    const dir = tempDir("plc-vault-refused-");
    const keyFile = join(dir, "connections.key");
    const service = fakeSecretService();
    service.fail("Cannot autolaunch D-Bus without X11 $DISPLAY");
    const key = secretServiceKeySource(keyFile, noSealedData, service.deps, "alice").load();
    expect(readFileSync(keyFile, "utf8").trim()).toBe(key.toString("hex"));
    expect(service.notices[0]).toMatch(/could not save the key to the Secret Service \(Cannot autolaunch/);
  });

  it("never creates a new key when the marked Secret Service cannot be read", () => {
    const dir = tempDir("plc-vault-locked-");
    const keyFile = join(dir, "connections.key");
    const service = fakeSecretService();
    secretServiceKeySource(keyFile, noSealedData, service.deps, "alice").load();
    service.fail("the keyring is locked");
    expect(() => secretServiceKeySource(keyFile, noSealedData, service.deps, "alice").load())
      .toThrow(/kept in the Secret Service, but it cannot be read \(the keyring is locked\); not creating a new key/);
    expect(existsSync(keyFile)).toBe(false);
    expect(service.calls.store).toBe(1);
  });

  it("does not create a key when the vault already has encrypted data, or when it only reads", () => {
    const dir = tempDir("plc-vault-sealed-");
    const keyFile = join(dir, "connections.key");
    const service = fakeSecretService();
    expect(() => secretServiceKeySource(keyFile, { hasSealedData: () => true }, service.deps, "alice").load())
      .toThrow(/already has encrypted data/);
    expect(() => secretServiceKeySource(keyFile, {}, service.deps, "alice").load()).toThrow(/only reads it/);
    expect(service.calls.store).toBe(0);
    expect(existsSync(keyFile)).toBe(false);
  });

  it("keeps using an existing key file from an earlier version", () => {
    const dir = tempDir("plc-vault-existing-");
    const keyFile = join(dir, "connections.key");
    const hex = "ab".repeat(32);
    writeFileSync(keyFile, hex, { mode: 0o600 });
    const service = fakeSecretService();
    expect(secretServiceKeySource(keyFile, noSealedData, service.deps, "alice").load().toString("hex")).toBe(hex);
    expect(service.calls.lookup).toBe(0);
  });
});
