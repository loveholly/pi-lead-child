// 一个项目登记了几个仓库时，先用磁盘上有 git 远端（origin）的那个（工单 #580）。
// 账本里的 remote_url 是登记时记下的，不等于目录里现在真有 origin；执行要 fetch origin，没有它就跑不起来。
// 有远端的排前面，组内保持原来的顺序；都没有远端时，顺序和原来一样。
import { originRemoteUrlAsync } from "./lookup/git.js";

export interface RemoteMarked<T> {
  repo: T;
  hasRemote: boolean;
}

export async function preferReposWithRemote<T>(
  repos: readonly T[],
  rootOf: (repo: T) => string,
  remoteOf: (root: string) => Promise<string | null> = originRemoteUrlAsync,
): Promise<Array<RemoteMarked<T>>> {
  const marked = await Promise.all(repos.map(async (repo) => ({
    repo,
    hasRemote: Boolean(await remoteOf(rootOf(repo)).catch(() => null)),
  })));
  return [...marked.filter((entry) => entry.hasRemote), ...marked.filter((entry) => !entry.hasRemote)];
}
