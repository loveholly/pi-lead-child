// 构建壳：主进程和 preload 打成 CommonJS（Electron 的 sandbox preload 只能 require electron），安装页打成一个浏览器脚本。
// 输出到 desktop/dist/，electron-builder 只打包 dist/ 和 package.json。
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
await rm(dist, { recursive: true, force: true });
await mkdir(join(dist, "renderer"), { recursive: true });

const node = { bundle: true, platform: "node", format: "cjs", target: "node22", external: ["electron"], logLevel: "warning" };
await build({ ...node, entryPoints: [join(root, "src", "index.ts")], outfile: join(dist, "main.cjs") });
await build({ ...node, entryPoints: [join(root, "src", "preload.ts")], outfile: join(dist, "preload.cjs") });
// 后台服务的启动器（工单 #541）：打包时放到 Contents/Resources/agent-boot.cjs（desktop-builder.yml 的 extraResources）。
await build({ ...node, entryPoints: [join(root, "src", "agent-boot.ts")], outfile: join(dist, "agent-boot.cjs") });
await build({
  bundle: true, platform: "browser", format: "iife", target: "chrome130", logLevel: "warning",
  entryPoints: [join(root, "src", "renderer", "install.ts")], outfile: join(dist, "renderer", "install.js"),
});
for (const file of ["install.html", "install.css"]) {
  await copyFile(join(root, "src", "renderer", file), join(dist, "renderer", file));
}

// 后台服务的启动器（desktop/native/service-launcher.c）：打包时放到 Contents/MacOS/service-launcher（desktop-builder.yml 的
// extraFiles），plist 的 BundleProgram 是它。macOS 按它的 cdhash 认后台服务，所以字节要稳定：参数固定，最低系统版本和 SDK
// 版本写死（不然换 Xcode 就变），去掉调试信息（里面有临时文件名）。同一套 clang 和 ld 编两次结果一样。
// 只在 macOS 上编：别的系统不打包 App。
if (process.platform === "darwin") {
  execFileSync("/usr/bin/clang", [
    "-O2", "-arch", "arm64", "-mmacosx-version-min=13.0", "-Wl,-platform_version,macos,13.0,13.0", "-Wl,-S", "-Wl,-x",
    "-o", join(dist, "service-launcher"), join(root, "native", "service-launcher.c"),
  ], { stdio: "inherit" });
}
