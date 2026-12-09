// 认本机的 checkout（工单 #629）：上下文包写「本地有 checkout（…）」和派活解析 local_repos 用同一套写法，
// 免得上下文包说本地有，派活却说找不到。候选仓库来自 daemon 的扫描（lead 的 listLookupCandidates）。
//
// 认得的写法（不分大小写）：
//   - 仓库的名字：owner/name、name（候选的 repo 和它的 GitHub 远端）、根目录的目录名；
//   - 根目录的绝对路径，或者根目录里面的一个路径；~ 开头的按 home 展开。

/** 一个本机的 checkout：repo 是 owner/name（没有 GitHub 远端时是目录名），root 是根目录的绝对路径。 */
export interface LocalCheckoutCandidate {
  repo: string;
  root?: string;
  github?: { owner: string; repo: string } | null;
}

// 名字至少这么长才在原话里认（上下文包）：短的名字（例如 x、ui）到处都能碰上。
export const LOCAL_CHECKOUT_NAME_MIN = 3;

const lastSegment = (path: string) => path.replace(/[\\/]+$/u, "").split(/[\\/]/u).at(-1) ?? path;

/** 这个 checkout 的名字：owner/name、name、目录名。去重，保持这个顺序。 */
export function localCheckoutNames(candidate: LocalCheckoutCandidate): string[] {
  const full = candidate.github ? `${candidate.github.owner}/${candidate.github.repo}` : candidate.repo;
  const names = [candidate.repo, full, lastSegment(candidate.repo), ...(candidate.root ? [lastSegment(candidate.root)] : [])];
  return names.filter((name, index) => name.length > 0 && names.findIndex((other) => other.toLowerCase() === name.toLowerCase()) === index);
}

// 路径的写法归一：~ 展开，/ 合并，去掉末尾的 /。不碰文件系统（符号链接由调用方另外解析）。
function normalizePath(path: string, home: string | undefined): string | null {
  let value = path.trim();
  if (value === "~" || value.startsWith("~/")) {
    if (!home) return null;
    value = `${home.replace(/\/+$/u, "")}${value.slice(1)}`;
  }
  if (!value.startsWith("/")) return null;
  const parts: string[] = [];
  for (const part of value.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return `/${parts.join("/")}`;
}

/** 这个写法是不是一个路径（绝对路径或者 ~ 开头）。 */
export function isLocalCheckoutPath(wanted: string): boolean {
  const value = wanted.trim();
  return value.startsWith("/") || value === "~" || value.startsWith("~/");
}

/**
 * 在候选仓库里找 wanted 说的那个 checkout。路径：等于根目录，或者在根目录里面（选最长的根目录）。名字：按 localCheckoutNames，
 * 先比 owner/name 这样的全名，再比仓库名和目录名。认不出时是 null。
 */
export function findLocalCheckout<T extends LocalCheckoutCandidate>(
  candidates: readonly T[], wanted: string, options: { home?: string; realpath?: (path: string) => string | null } = {},
): T | null {
  const value = wanted.trim();
  if (!value) return null;
  if (isLocalCheckoutPath(value)) {
    const path = normalizePath(value, options.home);
    if (!path) return null;
    const real = options.realpath?.(path) ?? null;
    const paths = [...new Set([path, ...(real ? [real] : [])].map((entry) => entry.toLowerCase()))];
    let best: T | null = null;
    let bestLength = -1;
    for (const candidate of candidates) {
      const root = candidate.root ? normalizePath(candidate.root, options.home)?.toLowerCase() : null;
      if (!root) continue;
      if (paths.some((entry) => entry === root || entry.startsWith(`${root}/`)) && root.length > bestLength) {
        best = candidate;
        bestLength = root.length;
      }
    }
    return best;
  }
  const lower = value.replace(/\.git$/u, "").toLowerCase();
  const named = (full: boolean) => candidates.find((candidate) => localCheckoutNames(candidate)
    .some((name) => name.includes("/") === full && name.toLowerCase() === lower));
  return named(true) ?? named(false) ?? null;
}

/**
 * 派活清单里的本地仓库（computeRunGrant 的 resolveLocalRepo）：按 findLocalCheckout 认，name 写候选的 owner/name，
 * root 是根目录，github 是远端。认不出时是 null（computeRunGrant 写进 dropped）。
 */
export function grantLocalRepoOf(
  candidates: readonly LocalCheckoutCandidate[], wanted: string, options: { home?: string; realpath?: (path: string) => string | null } = {},
): { name: string; root: string; github?: string } | null {
  const found = findLocalCheckout(candidates, wanted, options);
  if (!found?.root) return null;
  return { name: found.repo, root: found.root, ...(found.github ? { github: `${found.github.owner}/${found.github.repo}` } : {}) };
}
