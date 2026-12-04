import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { openDb, type Db } from "@pi-lead-child/store";
import { tempDir } from "@pi-lead-child/core/testing";
import { createLeadTools, type LeadDeps } from "../src/tools.js";
import { getItem } from "@pi-lead-child/store";
import { findProject, listProjectRepositories } from "@pi-lead-child/store";
import { createItem } from "@pi-lead-child/store";

let db: Db;
let deps: LeadDeps;

function tool(name: string) {
  const found = createLeadTools(deps).find((candidate: any) => candidate.name === name) as any;
  if (!found) throw new Error(`tool ${name} not found`);
  return found;
}

beforeEach(() => {
  const dir = tempDir("plc-lead-kernel-");
  db = openDb(join(dir, "plc.db"));
  deps = { db, dbPath: join(dir, "plc.db"), dataDir: dir };
});

describe("Lead kernel tools", () => {
  it("creates items through Coordinator project resolution", async () => {
    await tool("create_project").execute("x", { name: "returns", summary: "buyer and seller" });
    await tool("create_task").execute("x", {
      title: "audit", brief: "b", project: "returns", runtime: "codex",
    });
    expect(getItem(db, 1)).toMatchObject({ project: "returns", project_id: 1, requested_runtime: "codex" });
  });

  it("links repositories and transactionally merges logical projects", async () => {
    await tool("create_project").execute("x", { name: "returns-buyer" });
    await tool("create_project").execute("x", { name: "returns" });
    await tool("link_project_repository").execute("x", {
      project: "returns-buyer", repo_root: "/tmp/buyer", repo_name: "buyer", role: "buyer",
    });
    await tool("merge_projects").execute("x", {
      source: "returns-buyer", target: "returns", reason: "same logical product",
    });
    const project = findProject(db, "returns")!;
    expect(listProjectRepositories(db, project.id)).toEqual([
      expect.objectContaining({ repo_name: "buyer", role: "buyer" }),
    ]);
    expect(findProject(db, "returns-buyer")?.id).toBe(project.id);
  });

  // 工单 #580：登记错的仓库能撤掉，只撤登记，不删文件，账本里查得到谁、什么时候、为什么。
  it("unlinks one repository from a project, keeps the files, and shows the record in get_project", async () => {
    await tool("create_project").execute("x", { name: "shipping" });
    const wrong = tempDir("plc-unlink-wrong-");
    const right = tempDir("plc-unlink-right-");
    writeFileSync(join(wrong, "README.md"), "keep me");
    await tool("link_project_repository").execute("x", { project: "shipping", repo_root: wrong, repo_name: "shipping" });
    await tool("link_project_repository").execute("x", { project: "shipping", repo_root: right, repo_name: "shipping" });

    const result = await tool("unlink_project_repository").execute("x", {
      project: "shipping", repo_root: wrong, reason: "这个目录没有 git 远端",
    });

    expect(result.content[0].text).toContain("unlinked");
    const project = findProject(db, "shipping")!;
    expect(listProjectRepositories(db, project.id).map((repo) => repo.repo_root)).toEqual([right]);
    expect(existsSync(join(wrong, "README.md"))).toBe(true);
    const change = db.prepare("SELECT actor, reason, created_at FROM project_changes WHERE project_id=?").get(project.id) as
      { actor: string; reason: string; created_at: string };
    expect(change).toMatchObject({ actor: "lead", reason: "这个目录没有 git 远端" });
    const shown = (await tool("get_project").execute("x", { project: "shipping" })).content[0].text as string;
    expect(shown).toContain(`已解除关联 root=${wrong}（lead，${change.created_at} UTC，这个目录没有 git 远端）`);
    await expect(tool("unlink_project_repository").execute("x", {
      project: "shipping", repo_root: wrong, reason: "again",
    })).rejects.toThrow(/not linked to project/);
  });

  // 工单 #580：get_project 把有 git 远端的仓库排前面，没有的标出来；都没有时顺序不变。
  it("lists repositories with a git remote first in get_project", async () => {
    await tool("create_project").execute("x", { name: "shipping" });
    const noRemote = tempDir("plc-proj-noremote-");
    const withRemote = tempDir("plc-proj-remote-");
    execFileSync("git", ["init", "-q", withRemote]);
    execFileSync("git", ["-C", withRemote, "remote", "add", "origin", "https://github.com/acme/shipping.git"]);
    await tool("link_project_repository").execute("x", { project: "shipping", repo_root: noRemote, repo_name: "a" });
    await tool("link_project_repository").execute("x", { project: "shipping", repo_root: withRemote, repo_name: "b" });
    const lines = ((await tool("get_project").execute("x", { project: "shipping" })).content[0].text as string).split("\n");
    const repoLines = lines.filter((line) => line.startsWith("- "));
    expect(repoLines).toEqual([
      `- b role=- root=${withRemote}`,
      `- a role=- root=${noRemote} （无 git 远端）`,
    ]);
  });

  it("keeps the registration order in get_project when no repository has a git remote", async () => {
    await tool("create_project").execute("x", { name: "shipping" });
    const first = tempDir("plc-proj-first-");
    const second = tempDir("plc-proj-second-");
    await tool("link_project_repository").execute("x", { project: "shipping", repo_root: first, repo_name: "a" });
    await tool("link_project_repository").execute("x", { project: "shipping", repo_root: second, repo_name: "b" });
    const text = (await tool("get_project").execute("x", { project: "shipping" })).content[0].text as string;
    expect(text.split("\n").filter((line) => line.startsWith("- "))).toEqual([
      `- a role=- root=${first} （无 git 远端）`,
      `- b role=- root=${second} （无 git 远端）`,
    ]);
  });

  it("exposes hierarchy and learning/capability inspection tools", () => {
    const names = createLeadTools(deps).map((candidate: any) => candidate.name);
    expect(names).toEqual(expect.arrayContaining([
      "get_ticket_tree", "list_learning_candidates", "get_capability",
    ]));
  });

  it("rejects a Codex model from another provider before creating a Run", async () => {
    const itemId = createItem(db, { title: "execute", brief: "b", createdBy: "lead" });
    await expect(tool("spawn_child").execute("x", { reason: "测试开跑",
      ticket_id: itemId, runtime: "codex", model: "anthropic/claude-opus",
    })).rejects.toThrow(/runtime 'codex' cannot use model/);
    expect(getItem(db, itemId)?.stage).toBe("ready");
    expect(db.prepare("SELECT COUNT(*) AS n FROM runs WHERE item_id=?").get(itemId)).toEqual({ n: 0 });
  });

  it("does not let Lead use the PLC data directory as a child workspace", async () => {
    await expect(tool("create_task").execute("x", {
      title: "unsafe", brief: "b", workdir: deps.dataDir,
    })).rejects.toThrow(/points inside the PLC data directory/);
    expect(db.prepare("SELECT COUNT(*) AS n FROM items").get()).toEqual({ n: 0 });
  });
});
