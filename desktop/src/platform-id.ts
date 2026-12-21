// 壳支持的系统。平台之间的差别都在 platform.ts，这里只有名字，paths.ts 也用它（不引进 platform.ts 的其余部分）。
export type ShellPlatformId = "darwin" | "linux";

/** process.platform 对应的壳平台。不是 Linux 的都按 macOS 走：壳只在这两个系统上打包。 */
export function shellPlatformId(platform: NodeJS.Platform): ShellPlatformId {
  return platform === "linux" ? "linux" : "darwin";
}
