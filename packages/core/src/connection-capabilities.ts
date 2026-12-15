// 加载连接的工具元数据（工单 #707）。元数据是数据文件，随 skill 一起发：
//   <child-skills>/<角色>/skills/<skill>/connections/*.json
// 每个文件是一份 ConnectionCapabilityProfile（protocol 的 connection-capabilities.ts）。这里只认目录结构和格式，不认识任何连接：
// 换一个连接（例如 GitLab）只要在对应 skill 的 connections/ 下加一份文件。
// 同一个连接有好几份时，按路径排序取第一份，其余记进 problems。格式不对的文件跳过，也记进 problems。
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseConnectionCapabilityProfile, repositoryConnectionOf, type ConnectionCapabilityProfile } from "@pi-lead-child/protocol";
import { runtimeAsset } from "./config.js";

export interface LoadedCapabilityProfiles {
  profiles: ConnectionCapabilityProfile[];
  // 跳过的文件：路径和原因。
  problems: Array<{ path: string; reason: string }>;
}

const directories = (dir: string): string[] => existsSync(dir)
  ? readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()
  : [];

/** root 缺省是运行时的 child-skills 目录（源码里是 engine 的 src/child-skills，运行包里是 dist/assets/child-skills）。 */
export function loadConnectionCapabilityProfiles(root: string = runtimeAsset("child-skills")): LoadedCapabilityProfiles {
  const profiles: ConnectionCapabilityProfile[] = [];
  const problems: LoadedCapabilityProfiles["problems"] = [];
  for (const role of directories(root)) {
    for (const skill of directories(join(root, role, "skills"))) {
      const dir = join(root, role, "skills", skill, "connections");
      if (!existsSync(dir)) continue;
      for (const file of readdirSync(dir).filter((name) => name.endsWith(".json")).sort()) {
        const path = join(dir, file);
        try {
          const profile = parseConnectionCapabilityProfile(JSON.parse(readFileSync(path, "utf8")));
          if (profiles.some((kept) => kept.connection.toLowerCase() === profile.connection.toLowerCase())) {
            problems.push({ path, reason: `连接 ${profile.connection} 已经有一份工具元数据，这一份没有用` });
            continue;
          }
          profiles.push(profile);
        } catch (error) {
          problems.push({ path, reason: error instanceof Error ? error.message : String(error) });
        }
      }
    }
  }
  return { profiles, problems };
}

/** 代码仓库和 PR 所在的连接名，从随 skill 发的工具元数据取（protocol 的 repositoryConnectionOf）。没有时为 null。 */
export function repositoryConnection(root?: string): string | null {
  return repositoryConnectionOf(loadConnectionCapabilityProfiles(root).profiles);
}
