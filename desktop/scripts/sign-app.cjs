// electron-builder 的 afterSign 钩子（工单 #541）：用发版的自签名证书重新签整个 App。
//
// 为什么：ad-hoc 签名的签名要求是 cdhash，每次 App 更新都变，macOS 的隐私授权（本地网络、完全磁盘访问权限）就认不出
// 是同一个 App（2026-11-25 实测：「Failed to match existing code requirement」）。用一张固定的证书签名以后，签名要求是
// 「identifier "com.bytezard.plc" and certificate leaf = H"…"」，证书不换就不变。主人 2026-11-26 选了自签名证书，
// 不用 Apple 开发者证书。
//
// 证书从环境变量读（发版流程从 GitHub 的 secret 传进来），不进仓库，不打印：
//   BYTEZARD_CODESIGN_P12_BASE64   .p12（证书和私钥）的 base64
//   BYTEZARD_CODESIGN_PASSWORD     .p12 的口令
//   BYTEZARD_REQUIRE_CODESIGN=1    没有证书时失败（发版流程设它）；没设时留着 ad-hoc，打印警告
// 证书怎么生成见 scripts/desktop/make-signing-cert.sh。
//
// 做法：建一个临时 keychain（随机口令，放在系统临时目录），导入 .p12，用证书的 SHA-1 指纹签名（自签名证书不受系统
// 信任，codesign 照样能用它签），再校验。不论成败都删掉临时 keychain 和 .p12。所有命令都用参数数组，不经 shell。
//
// 临时 keychain 要放进用户的 keychain 搜索列表（签完恢复原来的列表）。codesign(1) 的 --keychain：「filename will not be
// searched to resolve the signing identity's certificate chain unless it is also on the user's search list」。
// v1.16.3 的发版流程（2026-11-30，GitHub Actions 的 macos-15）没有这一步，codesign 报
// 「The specified item could not be found in the keychain.」：--keychain 找到了身份，拼证书链时在搜索列表里找不到证书。
"use strict";
const { execFileSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const UNSIGNED_WARNING = "Bytezard Lead: no release signing certificate (BYTEZARD_CODESIGN_P12_BASE64); the App stays ad-hoc signed. "
  + "macOS privacy grants (Local Network, Full Disk Access) are lost after every App update with an ad-hoc signature.";

/** 证书的配置：有、没有、必须有但没有。 */
function signingPlan(env) {
  const p12 = env.BYTEZARD_CODESIGN_P12_BASE64 || "";
  const password = env.BYTEZARD_CODESIGN_PASSWORD || "";
  if (p12 && password) return { kind: "sign", p12, password };
  if (env.BYTEZARD_REQUIRE_CODESIGN === "1") return { kind: "missing" };
  return { kind: "adhoc" };
}

/** `security find-identity -p codesigning <keychain>` 的第一行身份的 SHA-1 指纹。没有时为 null。 */
function firstIdentityHash(output) {
  const match = /^\s*\d+\)\s+([0-9A-F]{40})\s/m.exec(output);
  return match ? match[1] : null;
}

function run(file, args, options = {}) {
  return execFileSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options });
}

/** `security list-keychains -d user` 的输出：每行一个带引号的路径。 */
function parseKeychainList(output) {
  return String(output).split("\n").map((line) => line.trim().replace(/^"(.*)"$/, "$1")).filter(Boolean);
}

/**
 * 用证书重新签 appPath（App 包，或者一个程序文件）。返回签名要求（日志用，不含密钥）。
 * options.identifier：签一个程序文件时给它的签名标识（运行包的 bin/lead-agent 是 com.bytezard.plc.agent）。
 */
function signWithCertificate(appPath, plan, exec = run, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bytezard-sign-"));
  const keychain = join(dir, "release.keychain-db");
  const p12 = join(dir, "release.p12");
  const keychainPassword = randomBytes(24).toString("hex");
  const security = "/usr/bin/security";
  let searchList = null;
  try {
    writeFileSync(p12, Buffer.from(plan.p12, "base64"), { mode: 0o600 });
    exec(security, ["create-keychain", "-p", keychainPassword, keychain]);
    exec(security, ["set-keychain-settings", keychain]);
    exec(security, ["unlock-keychain", "-p", keychainPassword, keychain]);
    // 放进搜索列表的最前面：codesign 拼证书链时只看搜索列表（见文件头）。原来的列表留着，签完放回去。
    searchList = parseKeychainList(exec(security, ["list-keychains", "-d", "user"]));
    exec(security, ["list-keychains", "-d", "user", "-s", keychain, ...searchList.filter((path) => path !== keychain)]);
    exec(security, ["import", p12, "-k", keychain, "-P", plan.password, "-T", "/usr/bin/codesign"]);
    exec(security, ["set-key-partition-list", "-S", "apple-tool:,apple:,codesign:", "-s", "-k", keychainPassword, keychain]);
    const identities = exec(security, ["find-identity", "-p", "codesigning", keychain]);
    const hash = firstIdentityHash(identities);
    if (!hash) throw new Error("the release certificate has no code signing identity");
    try {
      const identifier = options.identifier ? ["--identifier", options.identifier] : [];
      exec("/usr/bin/codesign", ["--force", "--deep", "--sign", hash, "--keychain", keychain, ...identifier, appPath]);
    } catch (error) {
      // 说清楚当时 keychain 里有什么、搜索列表是什么（只有路径和证书名，没有密钥）。
      const stderr = error && error.stderr ? String(error.stderr).trim() : String(error);
      let list = "";
      try {
        list = parseKeychainList(exec(security, ["list-keychains", "-d", "user"])).join(", ");
      } catch {
        list = "(could not read)";
      }
      throw new Error(`codesign failed: ${stderr}\nidentities in the release keychain:\n${String(identities).trim()}\nkeychain search list: ${list}`);
    }
    exec("/usr/bin/codesign", ["--verify", "--deep", "--strict", appPath]);
    const requirement = exec("/usr/bin/codesign", ["-d", "-r-", appPath], { stdio: ["ignore", "pipe", "pipe"] });
    return String(requirement).trim();
  } finally {
    if (searchList) {
      try {
        exec(security, ["list-keychains", "-d", "user", "-s", ...searchList]);
      } catch {
        // 恢复不了也要接着删临时 keychain：删掉以后它在列表里只是一个找不到的路径。
      }
    }
    try {
      exec(security, ["delete-keychain", keychain]);
    } catch {
      // 建失败时没有 keychain 可删。
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

/** electron-builder 的钩子。 */
async function afterSign(context) {
  if (context.electronPlatformName !== "darwin") return;
  const plan = signingPlan(process.env);
  if (plan.kind === "missing") {
    throw new Error("BYTEZARD_REQUIRE_CODESIGN=1, but BYTEZARD_CODESIGN_P12_BASE64 or BYTEZARD_CODESIGN_PASSWORD is not set.");
  }
  if (plan.kind === "adhoc") {
    console.warn(`\n⚠️  ${UNSIGNED_WARNING}\n`);
    return;
  }
  const appPath = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  const requirement = signWithCertificate(appPath, plan);
  console.log(`Bytezard Lead: signed with the release certificate. ${requirement.split("\n").filter((line) => line.startsWith("designated")).join(" ")}`);
}

module.exports = afterSign;
module.exports.default = afterSign;
module.exports.signingPlan = signingPlan;
module.exports.firstIdentityHash = firstIdentityHash;
module.exports.parseKeychainList = parseKeychainList;
module.exports.signWithCertificate = signWithCertificate;
module.exports.UNSIGNED_WARNING = UNSIGNED_WARNING;
