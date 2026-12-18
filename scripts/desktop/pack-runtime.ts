// 打包桌面版的 arm64 运行包（设计文档 docs/desktop/macos-desktop-design.md 第 2 节、P0-2）。
// 先在仓库根运行 npm run build && npm run build:web，再运行：
//   node --import tsx scripts/desktop/pack-runtime.ts --arch arm64 --version 1.3.0 --repository <owner>/<repo>
// 产出 out/runtime/、out/bytezard-lead-runtime-<版本>-arm64.tar.gz 和 out/manifest.json。用法见 docs/desktop/runtime-bundle.md。
// Linux（工单 #789，在 Linux 上运行）：加 --platform linux --arch x64|arm64，产出
// out/bytezard-lead-runtime-<版本>-linux-<架构>.tar.gz 和 out/manifest-linux-<架构>.json，不签名。
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { distDir, projectRoot } from "@pi-lead-child/core";
import { LATEST_SCHEMA_VERSION } from "@pi-lead-child/store";
import { readBuildProvenance } from "@pi-lead-child/supervisor";
import { DAEMON_EXTERNALS } from "../../apps/daemon/scripts/externals.js";
import { packRuntime } from "./lib/pack.js";
import { PACK_USAGE, parseNodeVersionFile, parsePackArgs, UsageError } from "./lib/release.js";
import { sourceTreeOf } from "./lib/source.js";
import { releaseAgentSigner, releaseMachOSigner } from "./lib/agent-signing.js";

const signApp = createRequire(import.meta.url)("../../desktop/scripts/sign-app.cjs");

try {
  const args = parsePackArgs(process.argv.slice(2));
  const root = projectRoot();
  const linux = args.platform === "linux";
  const result = await packRuntime({
    target: { platform: args.platform, arch: args.arch },
    repoRoot: root,
    outDir: args.out ? resolve(args.out) : join(root, "out"),
    version: args.version,
    repository: args.repository,
    nodeVersion: parseNodeVersionFile(readFileSync(join(root, "desktop", "node-version"), "utf8")),
    schemaVersion: LATEST_SCHEMA_VERSION,
    sourceTree: sourceTreeOf(readBuildProvenance(distDir()), (gitArgs) => execFileSync("git", gitArgs, { cwd: root, encoding: "utf8" })),
    externals: DAEMON_EXTERNALS,
    nodeDistUrl: args.nodeDistUrl ?? undefined,
    log: (line) => console.log(`[pack-runtime] ${line}`),
    // 有发版证书时 bin/lead-agent 也用它签（工单 #541）；没有时 ad-hoc，并打印警告。
    ...(linux ? {} : {
      sign: releaseAgentSigner(process.env, signApp, (line) => console.warn(`[pack-runtime] ${line}`)),
      signMachO: releaseMachOSigner(process.env, signApp),
    }),
  });
  console.log(JSON.stringify({
    ok: true, runtime: result.runtimeDir, archive: result.archive, manifest: result.manifestPath,
    version: result.release.version, node: result.release.node, schemaVersion: result.release.schemaVersion,
  }));
} catch (error) {
  if (error instanceof UsageError) {
    console.error(`[pack-runtime] ${error.message}\n${PACK_USAGE}`);
    process.exit(2);
  }
  console.error(`[pack-runtime] 打包失败：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
