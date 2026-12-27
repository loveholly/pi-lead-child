import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { managedInstall } from "../src/managed-gateway.js";
import { checkSandbox, managedDependencies, managedSandbox, stageSandbox } from "../src/managed-runtime.js";

it("uses the same pinned Pi SDK and CLI as the shipped runtime", () => {
  const lock = JSON.parse(readFileSync("package-lock.json", "utf8")).packages;
  for (const [name, version] of Object.entries(managedDependencies)) {
    expect(version).toBe(lock["node_modules/" + name].version);
  }
  expect(managedDependencies["@earendil-works/pi-coding-agent"]).toBe("1.12.0");
});

it("restores the Linux sandbox helper after a scripts-disabled SSH install and rejects unknown bytes", () => {
  const root = tempDir("plc-runtime-");
  const file = join(root, "node_modules/@anthropic-ai/sandbox-runtime/dist/sandbox/linux-sandbox-utils.js");
  mkdirSync(dirname(file), { recursive: true });
  const source = readFileSync(createRequire(import.meta.url).resolve(
    "@anthropic-ai/sandbox-runtime/dist/sandbox/linux-sandbox-utils.js"), "utf8");
  const start = source.indexOf("/**\n * Hands the mount points");
  const end = source.indexOf("\n}", source.indexOf("export function takeBwrapMountPoints()")) + 3;
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const stock = source.slice(0, start) + source.slice(end);
  const install = (payload = managedSandbox()) => execFileSync("python3", ["-c",
    "import base64,hashlib,sys,pathlib\ntmp=pathlib.Path.cwd()\npayload=sys.stdin.read()\n" + stageSandbox,
  ], { cwd: root, input: payload, stdio: ["pipe","pipe","pipe"] });
  writeFileSync(file, stock);
  expect(() => install("invalid")).toThrow();
  expect(readFileSync(file, "utf8")).toBe(stock);
  install();
  expect(readFileSync(file, "utf8")).toBe(source);
  install();
  writeFileSync(file, "unexpected version");
  expect(() => install()).toThrow();
  expect(readFileSync(file, "utf8")).toBe("unexpected version");
});

it("embeds valid staging and import checks before the staged Gateway becomes live", () => {
  execFileSync("python3", ["-c", "import sys; compile(sys.stdin.read(), '<install>', 'exec')"],
    { input: managedInstall });
  const check = managedInstall.indexOf(JSON.stringify(checkSandbox));
  expect(check).toBeGreaterThan(managedInstall.indexOf("replacement=base64.b64decode"));
  expect(check).toBeLessThan(managedInstall.indexOf("tmp.rename(root)"));
  execFileSync(process.execPath, ["--input-type=module", "-e", checkSandbox]);
});
