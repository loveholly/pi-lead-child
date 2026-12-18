// 读 ELF 文件头，看一个 Linux 二进制是哪个架构（工单 #789）。和 macho.ts 一样：打包时确认 Node 和 better-sqlite3 的 .node
// 是目标架构，在错的机器上装依赖时尽早失败。不调 file 命令。
import { closeSync, openSync, readSync } from "node:fs";

// e_machine 的取值（System V ABI）：x86-64 是 62，AArch64 是 183。名字用 Node 的 process.arch。
const MACHINES: Record<number, string> = { 62: "x64", 183: "arm64", 3: "ia32", 40: "arm" };

/** 文件头里的架构。不是 ELF 时返回 null。 */
export function elfArchitecture(header: Buffer): string | null {
  if (header.length < 20 || header.readUInt32BE(0) !== 0x7f454c46) return null;
  // EI_DATA：1 是小端，2 是大端。e_machine 在偏移 18，两个字节。
  const machine = header[5] === 2 ? header.readUInt16BE(18) : header.readUInt16LE(18);
  return MACHINES[machine] ?? `machine-${machine}`;
}

/** path 是 arch 架构的 ELF 文件，否则抛错，消息里写 label。 */
export function assertElfArch(path: string, label: string, arch: string): void {
  const fd = openSync(path, "r");
  const header = Buffer.alloc(20);
  try {
    readSync(fd, header, 0, 20, 0);
  } finally {
    closeSync(fd);
  }
  const found = elfArchitecture(header);
  if (found === null) throw new Error(`${label}（${path}）不是 ELF 文件`);
  if (found !== arch) throw new Error(`${label}（${path}）是 ${found} 架构，要的是 ${arch}`);
}
