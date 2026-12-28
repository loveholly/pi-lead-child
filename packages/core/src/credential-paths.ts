// 哪些路径是凭证（清单从 lead 的 credential-guard.ts 搬来，工单 #933）：Lead 的只读工具和「把本机文件挂到工单」用同一份。
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";

// 整个目录都是凭证的地方（相对 home）。
const CREDENTIAL_DIRS = [
  ".ssh", ".aws", ".cli-proxy-api", ".gnupg", ".password-store", ".config/gcloud", ".azure", ".kube",
];
// 单个的凭证文件（相对 home）。
const CREDENTIAL_FILES = [
  ".docker/config.json", ".config/gh/hosts.yml", ".codex/auth.json", ".claude/.credentials.json",
  ".gemini/oauth_creds.json", ".pi/agent/auth.json",
];
// 在哪里都算凭证的文件名（小写比较）。
const CREDENTIAL_NAMES = new Set([
  ".env", ".netrc", ".git-credentials", "auth.json", "oauth_creds.json", ".credentials.json", "cli-credential.json",
  "application_default_credentials.json",
]);
const CREDENTIAL_EXTENSIONS = [".pem", ".key", ".p12", ".pfx"];
const CREDENTIAL_PREFIXES = ["id_rsa", "id_ed25519", "id_ecdsa", "id_dsa", "secrets."];
// credentials 开头、后面没有别的或者接着 . - _ 的名字算凭证：credentials、credentials.json、credentials.bak.json、
// credentials_old 都算（2026-10-19 复审：备份名不能放行）。后面紧跟字母的（credentialStore.ts）和源码、文档
// （credentials.ts、credentials-helper.md）不算。
const CREDENTIALS_PREFIX = "credentials";
const SOURCE_EXTENSIONS = new Set([
  ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".py", ".go", ".rs", ".java", ".kt", ".rb", ".swift", ".c", ".h",
  ".cc", ".cpp", ".cs", ".php", ".scala", ".vue", ".svelte", ".md", ".mdx",
]);

function credentialsLikeName(lowerName: string): boolean {
  if (!lowerName.startsWith(CREDENTIALS_PREFIX)) return false;
  const rest = lowerName.slice(CREDENTIALS_PREFIX.length);
  if (rest && !/^[._-]/.test(rest)) return false;
  return !SOURCE_EXTENSIONS.has(extname(lowerName));
}
// .env.* 里的示例文件不算凭证。
const ENV_EXAMPLES = new Set([".env.example", ".env.sample", ".env.template"]);

function within(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function lower(path: string): string {
  return path.toLowerCase();
}

/** 一个文件名本身是不是凭证文件。 */
export function credentialFileName(name: string): boolean {
  const lowerName = name.toLowerCase();
  if (CREDENTIAL_NAMES.has(lowerName)) return true;
  if (lowerName.startsWith(".env.")) return !ENV_EXAMPLES.has(lowerName);
  if (CREDENTIAL_EXTENSIONS.some((extension) => lowerName.endsWith(extension))) return true;
  if (credentialsLikeName(lowerName)) return true;
  return CREDENTIAL_PREFIXES.some((prefix) => lowerName.startsWith(prefix));
}

// 一个绝对路径（已经展开、规范化）为什么是凭证。不是时返回 null。macOS 的文件系统不分大小写，所以按小写比较。
export function credentialReasonFor(path: string, home: string): string | null {
  const lowerPath = lower(path);
  const lowerHome = lower(home);
  for (const dir of CREDENTIAL_DIRS) {
    if (within(lowerPath, join(lowerHome, dir))) return `${join("~", dir)} 是凭证目录`;
  }
  for (const file of CREDENTIAL_FILES) {
    if (lowerPath === join(lowerHome, file)) return `${join("~", file)} 是凭证文件`;
  }
  // 路径中间的任何一段是凭证目录名时也算（例如别处的 .ssh）。
  const segments = lowerPath.split(sep);
  if (segments.some((segment) => segment === ".ssh" || segment === ".aws" || segment === ".gnupg" || segment === ".cli-proxy-api")) {
    return "路径在凭证目录里";
  }
  if (credentialFileName(basename(path))) return `${basename(path)} 是凭证文件`;
  return null;
}
