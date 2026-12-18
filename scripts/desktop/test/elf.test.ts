// 工单 #789：Linux 运行包里的 Node 和 better-sqlite3 要是目标架构的 ELF 文件。
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { assertElfArch, elfArchitecture } from "../lib/elf.js";

function elfHeader(machine: number, bigEndian = false): Buffer {
  const header = Buffer.alloc(64);
  header.writeUInt32BE(0x7f454c46, 0);
  header[4] = 2;
  header[5] = bigEndian ? 2 : 1;
  if (bigEndian) header.writeUInt16BE(machine, 18);
  else header.writeUInt16LE(machine, 18);
  return header;
}

describe("elfArchitecture", () => {
  it("reads x86-64 and AArch64 as Node's arch names", () => {
    expect(elfArchitecture(elfHeader(62))).toBe("x64");
    expect(elfArchitecture(elfHeader(183))).toBe("arm64");
    expect(elfArchitecture(elfHeader(183, true))).toBe("arm64");
    expect(elfArchitecture(Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBeNull();
  });

  it("fails on another architecture or a file that is not ELF", () => {
    const dir = tempDir("plc-elf-");
    writeFileSync(join(dir, "node"), elfHeader(62));
    expect(() => assertElfArch(join(dir, "node"), "bin/lead-agent", "x64")).not.toThrow();
    expect(() => assertElfArch(join(dir, "node"), "bin/lead-agent", "arm64")).toThrow(/是 x64 架构，要的是 arm64/);
    writeFileSync(join(dir, "text"), "#!/bin/sh\necho hi\n".padEnd(32, " "));
    expect(() => assertElfArch(join(dir, "text"), "x", "x64")).toThrow(/不是 ELF 文件/);
  });
});
