#!/usr/bin/env node
// 提交 PR 评审之前的前置条件校验（plc-pr-review skill 随附的脚本，工单 #707）。
//
// 只做本地判断，不联网：输入是评审 agent 用连接工具读到、存成文件的 JSON。
//   --event      想提交的结论：APPROVE、COMMENT 或 REQUEST_CHANGES。
//   --sha        评审时看的 head 提交号，要写完整的 40 位。
//   --pr         PR 的 JSON（pull_request_read 的 get）：看 head.sha、state、draft。
//   --threads    review 线程的 JSON（pull_request_read 的 get_review_comments）：看每条线程的 isResolved 和第一条评论的作者。
//   --checks     check run 的 JSON（pull_request_read 的 get_check_runs）。可选，和 --status 至少给一个才能批准。
//   --status     commit status 的 JSON（pull_request_read 的 get_status）。可选。
//   --reviews    review 列表的 JSON（pull_request_read 的 get_reviews）：PENDING 的那条只有自己看得到，它的作者就是我方账号。
//   --me         我方账号（GitHub login）。给了时不看 --reviews。
// 批准的条件：head 是完整的提交号并且和 PR 现在的 head 一致；PR 打开、不是 draft；线程都已 resolve；检查没有失败（还在跑的不拦）。
// 不满足时把 APPROVE 降成 COMMENT，reasons 写明哪条没满足。线程分成我方发起的（可以回复后 resolve）和别人发起的（请作者处理）。
// 输出一行 JSON 到 stdout：{ event, requested, downgraded, reasons, head, me, ownUnresolved, othersUnresolved, failingChecks, bodyPrefix }。
// 参数或文件有问题时退出码 2，stderr 写原因。
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const FULL_SHA = /^[0-9a-f]{40}$/i;
const EVENTS = new Set(["APPROVE", "COMMENT", "REQUEST_CHANGES"]);
const PASSING = new Set(["success", "neutral", "skipped"]);

function fail(message) {
  process.stderr.write(`${message}\n`);
  process.exit(2);
}

function parseArgs(argv) {
  const out = {};
  for (let index = 0; index < argv.length; index += 1) {
    const key = argv[index];
    if (!key.startsWith("--")) fail(`不认识的参数：${key}`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) fail(`${key} 后面要给值`);
    out[key.slice(2)] = value;
    index += 1;
  }
  return out;
}

function readJson(path, name) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    fail(`读不了 --${name} 的文件 ${path}：${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return JSON.parse(text);
  } catch {
    fail(`--${name} 的文件不是 JSON：${path}`);
  }
}

const isRecord = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const lower = (value) => (typeof value === "string" ? value.toLowerCase() : "");

function login(node) {
  if (!isRecord(node)) return null;
  for (const key of ["author", "user"]) {
    const who = node[key];
    if (isRecord(who) && typeof who.login === "string") return who.login;
  }
  return null;
}

/** 线程的第一条评论：comments 可以是数组，也可以是 { nodes: [...] }。 */
function firstComment(thread) {
  const comments = thread.comments;
  const list = Array.isArray(comments) ? comments : isRecord(comments) && Array.isArray(comments.nodes) ? comments.nodes : [];
  return list.find(isRecord) ?? null;
}

/** 找所有带布尔 isResolved（或 is_resolved）的对象。线程列表明确为空也算读懂。读不懂时为 null。 */
export function reviewThreads(value) {
  const threads = [];
  let sawList = false;
  const seen = new Set();
  const visit = (node, depth, key) => {
    if (depth > 8 || node === null || typeof node !== "object" || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      if (key !== null && /^(reviewThreads|review_threads|threads|nodes)$/.test(key)) sawList = true;
      for (const entry of node.slice(0, 1000)) visit(entry, depth + 1, null);
      return;
    }
    const resolved = typeof node.isResolved === "boolean" ? node.isResolved : typeof node.is_resolved === "boolean" ? node.is_resolved : null;
    if (resolved !== null) {
      const first = firstComment(node);
      threads.push({
        id: typeof node.id === "string" || typeof node.id === "number" ? String(node.id) : null,
        resolved,
        author: login(first) ?? login(node),
        // 回复评论的工具要 REST 的数字 id：GraphQL 的结果里 id 是节点 id（字符串），数字 id 在 databaseId。有 databaseId 时用它。
        firstCommentId: first && typeof first.databaseId === "number" ? String(first.databaseId)
          : first && (typeof first.id === "string" || typeof first.id === "number") ? String(first.id) : null,
      });
      return;
    }
    for (const [child, entry] of Object.entries(node).slice(0, 100)) visit(entry, depth + 1, child);
  };
  visit(value, 0, null);
  return threads.length || sawList ? threads : null;
}

function checkRuns(value) {
  const list = Array.isArray(value) ? value : isRecord(value) && Array.isArray(value.check_runs) ? value.check_runs : null;
  if (!list) return null;
  return list.filter(isRecord).map((run) => ({ name: typeof run.name === "string" ? run.name : "?", status: lower(run.status), conclusion: lower(run.conclusion) }));
}

function statuses(value) {
  if (!isRecord(value) || !Array.isArray(value.statuses)) return null;
  return value.statuses.filter(isRecord).map((entry) => ({ context: typeof entry.context === "string" ? entry.context : "?", state: lower(entry.state) }));
}

/** 我方账号：给了 --me 用它；否则是 review 列表里 PENDING 那条的作者（别人的 pending review 看不到）。 */
function myLogin(me, reviews) {
  if (typeof me === "string" && me.trim()) return me.trim();
  const list = Array.isArray(reviews) ? reviews : isRecord(reviews) && Array.isArray(reviews.reviews) ? reviews.reviews : [];
  const pending = list.filter(isRecord).filter((review) => lower(review.state) === "pending").map(login).filter(Boolean);
  return new Set(pending).size === 1 ? pending[0] : null;
}

/** 校验本体：输入已经是解析好的 JSON，返回结果。脚本和测试共用。 */
export function evaluate(input) {
  const requested = String(input.event ?? "").toUpperCase();
  if (!EVENTS.has(requested)) throw new Error(`--event 只能是 APPROVE、COMMENT 或 REQUEST_CHANGES，收到 ${input.event}`);
  const reasons = [];
  const pr = isRecord(input.pr) ? input.pr : null;
  const head = pr && isRecord(pr.head) && typeof pr.head.sha === "string" ? pr.head.sha : null;
  const sha = typeof input.sha === "string" ? input.sha.trim() : "";
  const me = myLogin(input.me, input.reviews);

  if (!pr || !head) reasons.push("读不出 PR 现在的 head 提交");
  if (!FULL_SHA.test(sha)) reasons.push(`评审的提交号要写完整的 40 位，收到「${sha || "空"}」`);
  else if (head && sha.toLowerCase() !== head.toLowerCase()) {
    reasons.push(`评审的是 ${sha.slice(0, 7)}，PR 现在的 head 是 ${head.slice(0, 7)}：有新提交，要重新评审`);
  }
  if (pr && typeof pr.state === "string" && lower(pr.state) !== "open") reasons.push(`PR 不是打开的（${pr.state}）`);
  if (pr && pr.draft === true) reasons.push("PR 还是 draft");

  const threads = input.threads === undefined ? null : reviewThreads(input.threads);
  const unresolved = (threads ?? []).filter((thread) => !thread.resolved);
  const mine = (thread) => me !== null && thread.author !== null && lower(thread.author) === lower(me);
  const ownUnresolved = unresolved.filter(mine);
  const othersUnresolved = unresolved.filter((thread) => !mine(thread));
  if (threads === null) reasons.push("看不出 review 线程有没有都 resolve");
  if (ownUnresolved.length) reasons.push(`我方发起的 ${ownUnresolved.length} 条线程还没 resolve：处理过的先回复再 resolve，然后重跑这个脚本`);
  if (othersUnresolved.length) {
    reasons.push(me === null
      ? `${othersUnresolved.length} 条线程没 resolve，认不出我方账号（给 --me 或 --reviews），按别人发起的算：请作者处理`
      : `别人发起的 ${othersUnresolved.length} 条线程没 resolve：不动它们，请作者处理`);
  }

  const runs = input.checks === undefined ? null : checkRuns(input.checks);
  const states = input.status === undefined ? null : statuses(input.status);
  if (runs === null && states === null) reasons.push("没有给检查结果（--checks 或 --status），不能确认 CI 没有失败");
  const failingChecks = [
    ...(runs ?? []).filter((run) => run.status === "completed" && !PASSING.has(run.conclusion)).map((run) => run.name),
    ...(states ?? []).filter((entry) => entry.state === "failure" || entry.state === "error").map((entry) => entry.context),
  ];
  if (failingChecks.length) reasons.push(`检查没通过：${failingChecks.slice(0, 5).join("、")}`);

  const downgraded = requested === "APPROVE" && reasons.length > 0;
  const event = downgraded ? "COMMENT" : requested;
  return {
    event, requested, downgraded,
    // 只有 APPROVE 要满足这些条件；COMMENT、REQUEST_CHANGES 照常提交，reasons 仅供参考。
    reasons,
    head, me,
    ownUnresolved: ownUnresolved.map(({ id, firstCommentId }) => ({ id, firstCommentId })),
    othersUnresolved: othersUnresolved.map(({ id, author }) => ({ id, author })),
    failingChecks,
    bodyPrefix: downgraded ? `原来的结论：APPROVE。没有提交 APPROVE，因为：${reasons.join("；")}。` : "",
  };
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  for (const required of ["event", "sha", "pr", "threads"]) if (!args[required]) fail(`要给 --${required}`);
  const input = { event: args.event, sha: args.sha, me: args.me };
  for (const name of ["pr", "threads", "checks", "status", "reviews"]) if (args[name]) input[name] = readJson(args[name], name);
  try {
    process.stdout.write(`${JSON.stringify(evaluate(input))}\n`);
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
}
