// 工单 #580：一个项目有几个仓库时，先用有 git 远端的那个；都没有时顺序不变。
import { describe, expect, it } from "vitest";
import { preferReposWithRemote } from "../src/project-repositories.js";

const remotes: Record<string, string | null> = {
  "/w/a": null, "/w/b": "https://github.com/acme/b.git", "/w/c": null, "/w/d": "git@github.com:acme/d.git",
};
const remoteOf = async (root: string) => remotes[root] ?? null;

describe("preferReposWithRemote", () => {
  it("puts repositories with a git remote first and keeps the order inside each group", async () => {
    const ordered = await preferReposWithRemote(["/w/a", "/w/b", "/w/c", "/w/d"], (root) => root, remoteOf);
    expect(ordered).toEqual([
      { repo: "/w/b", hasRemote: true }, { repo: "/w/d", hasRemote: true },
      { repo: "/w/a", hasRemote: false }, { repo: "/w/c", hasRemote: false },
    ]);
  });

  it("keeps the original order when no repository has a git remote", async () => {
    const ordered = await preferReposWithRemote(["/w/c", "/w/a"], (root) => root, remoteOf);
    expect(ordered.map((entry) => entry.repo)).toEqual(["/w/c", "/w/a"]);
  });

  it("treats a directory it cannot read as having no remote", async () => {
    const ordered = await preferReposWithRemote(["/w/x", "/w/b"], (root) => root, async (root) => {
      if (root === "/w/x") throw new Error("EACCES");
      return remoteOf(root);
    });
    expect(ordered.map((entry) => entry.hasRemote)).toEqual([true, false]);
  });
});
