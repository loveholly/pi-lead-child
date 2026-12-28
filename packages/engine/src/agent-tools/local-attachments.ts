// 把本机文件挂到工单上（工单 #933）：Lead 的 attach_to_ticket、create_task 和执行者的 add_ticket_attachments 用同一个读取函数。
//
// 文件由 daemon 在沙箱外读，所以这里自己守住沙箱的边界，再加上凭证的清单：
//   · 只收绝对路径，或者 ~/ 开头的路径；要是一个普通文件。
//   · 沙箱里不能读的（core 的 SandboxPolicy.denyRead）和凭证（core 的 credential-paths.ts）不读。
//     符号链接按它指向的地方再判断一次。
//   · 只收图片和文本，单个最大 10 MB：大小在读内容以前看，类型按内容核对（store 的 checkTicketAttachment）。
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { credentialReasonFor, sandboxPolicy } from "@pi-lead-child/core";
import { formatAttachmentBytes, TICKET_ATTACHMENT_MAX_BYTES, type TicketAttachment, type TicketAttachmentOrigin } from "@pi-lead-child/protocol";
import {
  addTicketAttachment, checkTicketAttachment, itemUpdatedEvent, publishGatewayEvents, type Db, type TicketAttachmentInput,
} from "@pi-lead-child/store";

/** 路径最长多少字。 */
export const LOCAL_ATTACHMENT_PATH_MAX = 1024;

/** 取到、核对过，还没写盘的一个附件。 */
export interface PreparedAttachment {
  sourceRef: string;
  name: string;
  mimeType: string;
  data: Uint8Array;
  origin: TicketAttachmentOrigin;
}

// 按后缀定的类型。没列的按纯文本核对：内容不是文字时拒绝。图片按文件头认，和后缀无关。
const TYPES: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
  ".md": "text/markdown", ".csv": "text/csv", ".html": "text/html", ".xml": "application/xml", ".json": "application/json",
  ".yaml": "application/yaml", ".yml": "application/yaml",
  // PDF 的内容可能全是可见字符，按内容认不出，所以写明。
  ".pdf": "application/pdf",
};

/** 一个引用是不是本机路径：/ 开头，或者 ~/ 开头。 */
export function isLocalAttachmentPath(ref: string): boolean {
  return isAbsolute(ref) || ref.startsWith("~/");
}

function within(path: string, root: string): boolean {
  const inside = relative(root, path);
  return inside === "" || (inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside));
}

// macOS 的数据卷也挂在这里：/System/Volumes/Data/Users/x 就是 /Users/x，realpath 不会把它换回来。
const MACOS_DATA_VOLUME = /^\/System\/Volumes\/Data(?=\/)/i;

// 一个绝对路径为什么不能读。能读时为 null。
function unreadableReason(written: string, home: string, denyRead: readonly string[]): string | null {
  const path = written.replace(MACOS_DATA_VOLUME, "");
  const credential = credentialReasonFor(path, home);
  if (credential) return credential;
  // 带通配的条目都在 ~/.ssh 下，上面整个目录已经挡住。macOS 的文件系统不分大小写，按小写比较。
  const denied = denyRead.some((root) => !root.includes("*") && within(path.toLowerCase(), root.toLowerCase()));
  return denied ? "沙箱里不能读它，里面有凭证或密钥" : null;
}

/** 读一个本机文件，核对它能不能当附件。不能时抛错，写清楚是哪个路径、为什么。不写盘、不记库。 */
export async function readLocalAttachment(
  requested: string, options: { dataDir: string; by: "lead" | "executor"; home?: string },
): Promise<PreparedAttachment> {
  const home = options.home ?? homedir();
  const trimmed = requested.trim();
  const shown = JSON.stringify(trimmed.slice(0, 200));
  if (!isLocalAttachmentPath(trimmed) || trimmed.length > LOCAL_ATTACHMENT_PATH_MAX || trimmed.includes("\u0000")) {
    throw new Error(`路径 ${shown} 不对：要写本机文件的绝对路径，最长 ${LOCAL_ATTACHMENT_PATH_MAX} 个字`);
  }
  const path = resolve(trimmed.startsWith("~/") ? join(home, trimmed.slice(2)) : trimmed);
  const { denyRead } = sandboxPolicy({ role: "executor", writable: [], dataDir: options.dataDir, home });
  const assertReadable = (candidate: string, base: string) => {
    const reason = unreadableReason(candidate, base, denyRead);
    if (reason) throw new Error(`不能挂 ${shown}：${reason}`);
  };
  // 先按写的路径判断：凭证目录里有没有这个文件，也不告诉调用方。
  assertReadable(path, home);
  let real: string;
  try {
    real = await realpath(path);
  } catch {
    throw new Error(`没有 ${shown} 这个文件`);
  }
  assertReadable(real, home);
  assertReadable(real, await realpath(home).catch(() => home));

  // 不跟随最后一节的符号链接；O_NONBLOCK：打开命名管道时不等对方。
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    throw new Error(`打不开 ${shown}（${(error as NodeJS.ErrnoException).code ?? "未知错误"}）`);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`${shown} 不是一个普通文件`);
    if (stat.size > TICKET_ATTACHMENT_MAX_BYTES) {
      throw new Error(`${shown} 有 ${formatAttachmentBytes(stat.size)}，超过了单个附件的上限 ${formatAttachmentBytes(TICKET_ATTACHMENT_MAX_BYTES)}`);
    }
    const data = await handle.readFile();
    const name = basename(path);
    const checked = checkTicketAttachment({ name, mimeType: TYPES[extname(name).toLowerCase()] ?? "text/plain", data });
    // 同一个路径、同样的内容只挂一次；重新截的图（路径一样、内容变了）再挂一个。
    const hash = createHash("sha256").update(real).update("\0").update(data).digest("hex");
    return { sourceRef: `file:${hash}`, name, mimeType: checked.mimeType, data, origin: { kind: "local", source: options.by } };
  } finally {
    await handle.close();
  }
}

/** 把取到的文件挂到工单上（写盘、记库），工单的更新时间改成现在，界面重新读。返回挂上的和原来就挂过的。 */
export async function storePreparedAttachments(
  db: Db, dataDir: string, itemId: number, prepared: readonly PreparedAttachment[], addedBy: TicketAttachmentInput["addedBy"],
): Promise<{ attachment: TicketAttachment; added: boolean }[]> {
  const results: { attachment: TicketAttachment; added: boolean }[] = [];
  for (const file of prepared) results.push(await addTicketAttachment(db, dataDir, { itemId, ...file, addedBy }));
  if (results.some((result) => result.added)) {
    db.prepare("UPDATE items SET updated_at = datetime('now') WHERE id = ?").run(itemId);
    publishGatewayEvents(db, [itemUpdatedEvent(itemId)]);
  }
  return results;
}
