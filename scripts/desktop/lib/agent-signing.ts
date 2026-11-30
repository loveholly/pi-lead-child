// 运行包里 bin/lead-agent 的签名（工单 #541）。
//
// 后台服务正常时由 App 的程序拉起，lead-agent 是它的子进程，隐私授权算在 App 名下，lead-agent 自己的签名不影响授权。
// 但 App 注册后台服务失败、退回 ~/Library/LaunchAgents 里的 plist 时（v1.16.3，2026-11-30），launchd 直接拉起
// lead-agent，macOS 按它自己的签名认人：ad-hoc 签名每个版本都不一样，「本地网络」里每发一版多一条 lead-agent。
// 所以有发版证书时，lead-agent 也用它签，签名要求固定为「identifier "com.bytezard.plc.agent" and certificate leaf = …」。
// 证书从环境变量读，和 App 的签名钩子（desktop/scripts/sign-app.cjs）用同一份，规则也一样：
//   有证书：用它签；BYTEZARD_REQUIRE_CODESIGN=1 但没有证书：失败；都没有：ad-hoc，打印警告。
import { adhocSign, type SignFn } from "@pi-lead-child/supervisor";

type SigningPlan = { kind: "sign"; p12: string; password: string } | { kind: "missing" } | { kind: "adhoc" };

export interface SignApp {
  signingPlan(env: NodeJS.ProcessEnv): SigningPlan;
  signWithCertificate(path: string, plan: SigningPlan, exec?: unknown, options?: { identifier?: string }): string;
}

export const UNSIGNED_AGENT_WARNING = "no release signing certificate (BYTEZARD_CODESIGN_P12_BASE64); bin/lead-agent stays ad-hoc signed.";

/**
 * 运行包里其余 Mach-O 文件（原生模块）的签名函数：有发版证书时用它签；没有时为 undefined，pack 不动它们（保留原来的签名）。
 * 它们是 lead-agent 加载的库，不单独运行；签名为的是运行包里的程序都是同一个身份（Fairy 2026-11-30 的要求）。
 */
export function releaseMachOSigner(env: NodeJS.ProcessEnv, signApp: SignApp): ((path: string) => Promise<void>) | undefined {
  const plan = signApp.signingPlan(env);
  if (plan.kind !== "sign") return undefined;
  return async (path) => {
    signApp.signWithCertificate(path, plan);
  };
}

/** 运行包的签名函数。没有证书且要求有时抛错。 */
export function releaseAgentSigner(env: NodeJS.ProcessEnv, signApp: SignApp, warn: (line: string) => void = () => {}): SignFn {
  const plan = signApp.signingPlan(env);
  if (plan.kind === "missing") {
    throw new Error("BYTEZARD_REQUIRE_CODESIGN=1, but BYTEZARD_CODESIGN_P12_BASE64 or BYTEZARD_CODESIGN_PASSWORD is not set.");
  }
  if (plan.kind === "adhoc") {
    warn(UNSIGNED_AGENT_WARNING);
    return adhocSign;
  }
  return async (path, identifier) => {
    signApp.signWithCertificate(path, plan, undefined, { identifier });
  };
}
