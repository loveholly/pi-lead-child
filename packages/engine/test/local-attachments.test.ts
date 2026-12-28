// 工单 #933：执行者的截图存在本机，挂不到工单上，用户在 App 里看不到。现在本机文件能挂：这里核对读文件的边界和执行者的工具。
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { beforeEach, describe, expect, it } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { TICKET_ATTACHMENT_MAX_BYTES } from "@pi-lead-child/protocol";
import { createItem, createRun, listTicketAttachments, openDb, readTicketAttachment, updateRun, type Db } from "@pi-lead-child/store";

import { AGENT_TOOL_DEFINITIONS, createAgentToolHandlers } from "../src/agent-tools/definitions.js";
import { readLocalAttachment } from "../src/agent-tools/local-attachments.js";

// 一个 1×1 的 PNG。
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

let home: string;
let dataDir: string;
let evidence: string;
const file = (path: string, data: string | Buffer = PNG) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, data);
  return path;
};
const read = (path: string) => readLocalAttachment(path, { dataDir, by: "executor", home });

beforeEach(() => {
  home = realpathSync(tempDir("plc-local-attach-"));
  dataDir = join(home, "data");
  evidence = join(home, "qa-cases", "evidence");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(evidence, { recursive: true });
});

describe("reading a local file as an attachment", () => {
  it("reads an image and a text file by absolute path, and an image by a ~/ path", async () => {
    const shot = file(join(evidence, "after.png"));
    expect(await read(shot)).toMatchObject({
      name: "after.png", mimeType: "image/png", data: PNG, origin: { kind: "local", source: "executor" },
      sourceRef: expect.stringMatching(/^file:[0-9a-f]{64}$/),
    });
    expect((await read("~/qa-cases/evidence/after.png")).sourceRef).toBe((await read(shot)).sourceRef);
    expect(await read(file(join(evidence, "run.log"), "第一步通过"))).toMatchObject({ mimeType: "text/plain" });
    expect(await read(file(join(evidence, "report.md"), "# 结果"))).toMatchObject({ mimeType: "text/markdown" });
    // macOS 截图的文件名里有窄空格（U+202F）。
    expect(await read(file(join(evidence, "Screenshot 3.04\u202fPM.png")))).toMatchObject({ name: "Screenshot 3.04\u202fPM.png" });
  });

  it("refuses a file over 10 MB with its size", async () => {
    const big = file(join(evidence, "big.png"));
    truncateSync(big, TICKET_ATTACHMENT_MAX_BYTES + 1024 * 1024);
    await expect(read(big)).rejects.toThrow("有 11 MB，超过了单个附件的上限 10 MB");
  });

  it("refuses a file that is not an image or text, and says why", async () => {
    await expect(read(file(join(evidence, "spec.pdf"), "%PDF-1.7"))).rejects.toThrow("附件只收图片（PNG、JPEG、GIF、WebP）和文本文件，spec.pdf 是 application/pdf");
    await expect(read(file(join(evidence, "a.zip"), Buffer.from([0x50, 0x4b, 3, 4, 0, 0xff])))).rejects.toThrow("附件 a.zip");
    await expect(read(file(join(evidence, "fake.png"), "not an image"))).rejects.toThrow("内容不是 PNG、JPEG、GIF、WebP 图片");
    await expect(read(evidence)).rejects.toThrow("不是一个普通文件");
    await expect(read(join(evidence, "missing.png"))).rejects.toThrow("missing.png\" 这个文件");
    await expect(read("evidence/after.png")).rejects.toThrow("要写本机文件的绝对路径");
  });

  it.skipIf(process.platform === "win32")("refuses a named pipe without waiting for a writer", async () => {
    const pipe = join(evidence, "pipe.txt");
    execFileSync("mkfifo", [pipe]);
    await expect(read(pipe)).rejects.toThrow("不是一个普通文件");
  });

  it("refuses credential directories and files, also through a symlink, before it says if the file exists", async () => {
    await expect(read(file(join(home, ".ssh", "shot.png")))).rejects.toThrow("~/.ssh 是凭证目录");
    await expect(read(join(home, ".aws", "missing.png"))).rejects.toThrow("~/.aws 是凭证目录");
    await expect(read(file(join(home, ".config", "gcloud", "a.txt"), "x"))).rejects.toThrow("~/.config/gcloud 是凭证目录");
    await expect(read(file(join(evidence, ".env"), "A=1"))).rejects.toThrow(".env 是凭证文件");
    const link = join(evidence, "innocent.png");
    symlinkSync(join(home, ".ssh", "shot.png"), link);
    await expect(read(link)).rejects.toThrow("~/.ssh 是凭证目录");
    symlinkSync(join(home, ".ssh"), join(evidence, "dir"));
    await expect(read(join(evidence, "dir", "shot.png"))).rejects.toThrow("~/.ssh 是凭证目录");
  });

  it("refuses a credential path written through the macOS data volume", async () => {
    await expect(read(join("/System/Volumes/Data", home, ".kube", "a.txt"))).rejects.toThrow("~/.kube 是凭证目录");
    await expect(read(join("/System/Volumes/Data", dataDir, "config.json"))).rejects.toThrow("沙箱里不能读它");
  });

  it("refuses what the sandbox cannot read: the keychains and the daemon's own secrets", async () => {
    await expect(read(file(join(home, "Library", "Keychains", "a.txt"), "x"))).rejects.toThrow("沙箱里不能读它");
    await expect(read(file(join(dataDir, "config.json"), "{}"))).rejects.toThrow("沙箱里不能读它");
    await expect(read(file(join(dataDir, "CONFIG.JSON"), "{}"))).rejects.toThrow("沙箱里不能读它");
  });
});

// 工单 #933 返工：以前先核对真实路径、再打开文件。两步之间把上级目录换成指向凭证目录的符号链接，就读出了里面的文件。
describe("a parent directory that changes during the read", () => {
  it("never returns a file from a credential directory", async () => {
    const dir = join(evidence, "dir");
    file(join(dir, "config.json"), "clean");
    file(join(dataDir, "config.json"), "SECRET");
    symlinkSync(dataDir, `${dir}.link`);
    expect(Buffer.from((await read(join(dir, "config.json"))).data).toString()).toBe("clean");
    // 另一个线程不停地把真目录 dir 换成指向数据目录的符号链接，再换回来。要换真目录：realpath 的结果里没有符号链接，
    // 只有解析以后才变成符号链接的那一节，打开时才会被跟过去。
    const swapper = new Worker(`
      const { renameSync } = require("node:fs");
      const { workerData: dir, parentPort } = require("node:worker_threads");
      const pause = () => { const until = performance.now() + 0.05; while (performance.now() < until); };
      parentPort.postMessage("ready");
      for (;;) {
        renameSync(dir, dir + ".real"); renameSync(dir + ".link", dir); pause();
        renameSync(dir, dir + ".link"); renameSync(dir + ".real", dir); pause();
      }
    `, { eval: true, workerData: dir });
    const seen = { clean: 0, secret: 0, refused: 0 };
    try {
      await new Promise((ready, failed) => { swapper.once("message", ready); swapper.once("error", failed); });
      const until = Date.now() + 4_000;
      await Promise.all(Array.from({ length: 8 }, async () => {
        while (Date.now() < until) {
          const text = await read(join(dir, "config.json")).then((found) => Buffer.from(found.data).toString(), () => null);
          seen[text === null ? "refused" : text === "clean" ? "clean" : "secret"] += 1;
        }
      }));
    } finally {
      await swapper.terminate();
    }
    expect(seen.secret, JSON.stringify(seen)).toBe(0);
    // 碰到过换成符号链接的时候，这个测试才算数。
    expect(seen.refused).toBeGreaterThan(0);
  }, 20_000);
});

describe("add_ticket_attachments (the executor's tool)", () => {
  let db: Db;
  let itemId: number;
  let runId: number;
  const add = (paths: unknown, run = runId) => createAgentToolHandlers({ db, itemId, runId: run, dataDir }).call("add_ticket_attachments", { paths });

  beforeEach(() => {
    db = openDb(join(dataDir, "plc.db"));
    itemId = createItem(db, { title: "t", brief: "b", createdBy: "lead" });
    runId = createRun(db, { itemId });
    updateRun(db, runId, { state: "running" });
  });

  it("is in the shared tool list, so Pi, Codex and Claude all get it", () => {
    expect(AGENT_TOOL_DEFINITIONS.map((tool) => tool.name)).toContain("add_ticket_attachments");
  });

  it("attaches the executor's screenshots from outside the workspace to its own ticket", async () => {
    const before = file(join(evidence, "before.png"));
    const after = file(join(evidence, "after.png"), Buffer.concat([PNG, Buffer.from([0])]));

    expect(await add([before, after])).toMatchObject({
      ticket_id: itemId, already_attached: [],
      attached: [{ name: "before.png", kind: "image", origin: "file on this computer, attached by the executor" }, { name: "after.png" }],
    });
    const attachments = listTicketAttachments(db, itemId);
    expect(attachments.map((attachment) => [attachment.name, attachment.origin])).toEqual([
      ["before.png", { kind: "local", source: "executor" }], ["after.png", { kind: "local", source: "executor" }],
    ]);
    expect((await readTicketAttachment(db, dataDir, itemId, attachments[0]!.id)).data).toEqual(PNG);

    // 同样的文件不重复挂；重新截的图（路径一样、内容变了）再挂一个。
    expect(await add([before])).toMatchObject({ attached: [], already_attached: [{ name: "before.png" }] });
    file(before, Buffer.concat([PNG, Buffer.from([1])]));
    expect(await add([before])).toMatchObject({ attached: [{ name: "before.png" }] });
    expect(listTicketAttachments(db, itemId)).toHaveLength(3);
  });

  it("attaches none of the batch when one file is refused", async () => {
    const good = file(join(evidence, "good.png"));
    await expect(add([good, file(join(evidence, ".ssh", "id.png"))])).rejects.toThrow("路径在凭证目录里");
    await expect(add([])).rejects.toThrow("paths must be an array of 1 to 10");
    expect(listTicketAttachments(db, itemId)).toEqual([]);
  });

  it("is refused for a reviewer and for a run that has ended", async () => {
    const good = file(join(evidence, "good.png"));
    updateRun(db, runId, { state: "finished" });
    await expect(add([good])).rejects.toThrow("has ended");
    db.prepare("UPDATE items SET stage = 'review' WHERE id = ?").run(itemId);
    const reviewer = createRun(db, { itemId, role: "reviewer" });
    updateRun(db, reviewer, { state: "running" });
    await expect(add([good], reviewer)).rejects.toThrow("a reviewer uses attach_review_evidence");
    expect(listTicketAttachments(db, itemId)).toEqual([]);
  });
});
