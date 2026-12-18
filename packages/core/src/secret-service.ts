// Linux 的系统凭证存储：freedesktop 的 Secret Service（GNOME Keyring、KWallet 等），用 libsecret 的 secret-tool 读写
// （工单 #789）。等于 macOS 上用 /usr/bin/security 读写 Keychain。
// - 读写都经子进程，参数用数组传，不经 shell。写入时值走标准输入（secret-tool store 从 stdin 读），不进 argv。
// - 「找不到」和「读不到」分开：secret-tool lookup 找不到时退出码 1、stderr 为空；连不上 D-Bus、钥匙串锁着这类问题
//   会在 stderr 写原因。读不到不能当成没有（同 macOS Keychain 的教训，工单 #243）。
// - 没有 secret-tool、或者没有会话总线（无桌面的服务器、容器）时不可用：调用方退回到文件存储并提示。
import { execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { findOnPath } from "./sandbox-policy.js";

const execFileAsync = promisify(execFile);

export const SECRET_TOOL = "secret-tool";
// 钥匙串锁着时 secret-tool 会等解锁：最多等这么久，不让 daemon 停住。
export const SECRET_TOOL_TIMEOUT_MS = 5_000;

export type SecretLookup = { state: "found"; value: string } | { state: "missing" } | { state: "error"; message: string };

function attributeArgs(attributes: Readonly<Record<string, string>>): string[] {
  return Object.entries(attributes).flatMap(([name, value]) => [name, value]);
}

/** 会话总线在不在：DBUS_SESSION_BUS_ADDRESS 设了，或者 systemd 的 /run/user/<uid>/bus 在。 */
export function sessionBusPresent(env: Record<string, string | undefined> = process.env): boolean {
  if (env.DBUS_SESSION_BUS_ADDRESS?.trim()) return true;
  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  return uid !== null && existsSync(`/run/user/${uid}/bus`);
}

/** 这台机器能不能用 Secret Service：Linux、PATH 上有 secret-tool、有会话总线。只看条件，不连。 */
export function secretServiceAvailable(
  platform: NodeJS.Platform = process.platform, env: Record<string, string | undefined> = process.env,
): boolean {
  return platform === "linux" && findOnPath(SECRET_TOOL, env) !== null && sessionBusPresent(env);
}

function lookupResult(status: number | null, stdout: string, stderr: string, error?: Error): SecretLookup {
  if (error) return { state: "error", message: error.message };
  if (status === 0) return { state: "found", value: stdout.replace(/\n$/, "") };
  if (status === 1 && !stderr.trim()) return { state: "missing" };
  return { state: "error", message: stderr.trim().split("\n")[0] || `secret-tool exited ${status}` };
}

/** 按属性读一项。 */
export function secretToolLookup(attributes: Readonly<Record<string, string>>, timeoutMs: number = SECRET_TOOL_TIMEOUT_MS): SecretLookup {
  const result = spawnSync(SECRET_TOOL, ["lookup", ...attributeArgs(attributes)], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs,
  });
  return lookupResult(result.status, result.stdout ?? "", result.stderr ?? "", result.error);
}

/** secretToolLookup 的异步版：不占 daemon 的主线程。 */
export async function secretToolLookupAsync(
  attributes: Readonly<Record<string, string>>, timeoutMs: number = SECRET_TOOL_TIMEOUT_MS,
): Promise<SecretLookup> {
  try {
    const { stdout, stderr } = await execFileAsync(SECRET_TOOL, ["lookup", ...attributeArgs(attributes)], { encoding: "utf8", timeout: timeoutMs });
    return lookupResult(0, stdout, stderr);
  } catch (error) {
    const failed = error as { code?: unknown; stdout?: string; stderr?: string; killed?: boolean; message?: string };
    if (typeof failed.code === "number") return lookupResult(failed.code, failed.stdout ?? "", failed.stderr ?? "");
    return { state: "error", message: failed.killed ? "secret-tool timed out" : failed.message ?? String(error) };
  }
}

/** 存一项（已有同属性的项时 Secret Service 会替换它）。值走标准输入。成功时为 null，否则是原因。 */
export function secretToolStore(
  label: string, attributes: Readonly<Record<string, string>>, value: string, timeoutMs: number = SECRET_TOOL_TIMEOUT_MS,
): string | null {
  const result = spawnSync(SECRET_TOOL, ["store", "--label", label, ...attributeArgs(attributes)], {
    input: value, encoding: "utf8", stdio: ["pipe", "ignore", "pipe"], timeout: timeoutMs,
  });
  if (result.error) return result.error.message;
  if (result.status === 0) return null;
  return (result.stderr ?? "").trim().split("\n")[0] || `secret-tool exited ${result.status}`;
}
