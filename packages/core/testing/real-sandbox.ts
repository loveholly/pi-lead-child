// 用真的沙箱跑的测试（sandbox-bash、sandbox-extension、sandbox-secrets、lead 的 hands）在哪些机器上跑（工单 #789）。
// macOS 总是跑（系统自带 sandbox-exec）。Linux 要 bubblewrap、socat 和 ripgrep：装了就跑；CI 上（CI=true）不管装没装都跑，
// 缺了就失败，不悄悄跳过（pr-checks 的 root-tests 装它们）。别的系统跳过。
import { sandboxDependencyProblem } from "../src/sandbox-policy.js";

export const realSandboxAvailable: boolean = process.platform === "darwin"
  || (process.platform === "linux" && (process.env.CI === "true" || sandboxDependencyProblem() === null));
