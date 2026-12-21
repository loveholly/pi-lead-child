// 把 Linux 的桌面端记进 manifest-linux-<架构>.json：文件名、大小和 SHA-256（工单 #810）。install-linux.sh 按它下载和校验。
// electron-builder 打出 tar.gz 以后、存成 workflow 产物以前运行（.github/workflows/release-linux.yml）：
//   node --import tsx scripts/desktop/add-linux-desktop.ts --manifest out/manifest-linux-x64.json \
//     --desktop out/desktop/bytezard-lead-desktop-<版本>-linux-x64.tar.gz
import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { sha256File, withLinuxDesktop, type UpdateManifest } from "./lib/release.js";

const USAGE = "用法：node --import tsx scripts/desktop/add-linux-desktop.ts --manifest <manifest-linux-<架构>.json> --desktop <tar.gz>";

function argument(name: string): string {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  if (!value || value.startsWith("--")) {
    console.error(`[add-linux-desktop] 缺少 ${name}\n${USAGE}`);
    process.exit(2);
  }
  return value;
}

try {
  const manifestPath = argument("--manifest");
  const desktopPath = argument("--desktop");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as UpdateManifest;
  const next = withLinuxDesktop(manifest, { file: basename(desktopPath), size: statSync(desktopPath).size, sha256: await sha256File(desktopPath) });
  const temp = `${manifestPath}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`);
  renameSync(temp, manifestPath);
  console.log(JSON.stringify({ ok: true, manifest: manifestPath, desktop: next.desktop }));
} catch (error) {
  console.error(`[add-linux-desktop] 失败：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
