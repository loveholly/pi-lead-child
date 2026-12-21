// A scripted OpenAI-compatible model for the Linux end-to-end check (.github/workflows/release-linux.yml, job install-ubuntu).
// It needs no API key and no network: pi talks to it on 127.0.0.1.
//
//   node fake-model.mjs --port 18080 --log /tmp/fake-model.jsonl
//
// The executor's conversation goes like this:
//   1. no tool result yet       → call bash: write e2e-proof.txt in the work directory (runs in the bubblewrap sandbox)
//   2. one tool result          → call ticket_update with status review and a completed checkpoint
//   3. more                     → a short final answer
// A reviewer gets review_verdict pass, then a final answer. The role comes from the prompt (core/src/config.ts writes
// "独立审查 agent" for a reviewer), not from the tool list: executors also see review_verdict.
// Every request is written to the log as one JSON line (the last message's role and the tool it answered), for evidence.
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";

function flag(name, fallback) {
  const at = process.argv.indexOf(name);
  return at >= 0 ? process.argv[at + 1] : fallback;
}

const port = Number(flag("--port", "18080"));
const log = flag("--log", null);
const PROOF_FILE = "e2e-proof.txt";

function record(entry) {
  if (log) appendFileSync(log, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
}

function toolNames(body) {
  return (body.tools ?? []).map((tool) => tool?.function?.name).filter(Boolean);
}

// The reviewer's prompt says it is the ticket's independent review agent (packages/core/src/config.ts).
const REVIEWER_MARK = "独立审查 agent";

/** The text of every system and user message, to tell the role apart. */
function promptText(messages) {
  return messages
    .filter((message) => message.role === "system" || message.role === "user")
    .map((message) => (typeof message.content === "string"
      ? message.content
      : (message.content ?? []).map((part) => part?.text ?? "").join("")))
    .join("\n");
}

function messageText(message) {
  if (!message) return "";
  return typeof message.content === "string" ? message.content : (message.content ?? []).map((part) => part?.text ?? "").join("");
}

export function isReviewer(body) {
  return promptText(body.messages ?? []).includes(REVIEWER_MARK);
}

/** What the model says next: a tool call or a final text. */
export function nextTurn(body) {
  const messages = body.messages ?? [];
  const toolResults = messages.filter((message) => message.role === "tool").length;
  const reviewer = isReviewer(body);
  if (reviewer) {
    if (toolResults === 0) {
      return { tool: "review_verdict", args: { verdict: "pass", evidence: "Linux end-to-end check: e2e-proof.txt was written by the executor.", criteria: [] } };
    }
    return { text: "Review submitted." };
  }
  if (toolResults === 0) {
    return { tool: "bash", args: { command: `echo "written on $(uname -s) in the sandbox" > ${PROOF_FILE} && cat ${PROOF_FILE}` } };
  }
  if (toolResults === 1) {
    // Only report the task done when bash really wrote the file; otherwise say what bash returned, so the ticket
    // does not reach review without a proof file (2026-12-21, Arch).
    const result = messageText(messages.filter((message) => message.role === "tool").at(-1));
    if (!result.includes("written on")) return { text: `bash did not write ${PROOF_FILE}: ${result.slice(0, 500)}` };
    return {
      tool: "ticket_update",
      args: {
        body_append: "Linux end-to-end check: wrote e2e-proof.txt.",
        status: "review",
        reason: "minimal task finished",
        checkpoint: {
          kind: "completed",
          title: "最小任务完成",
          summary: "在工作目录里写了 e2e-proof.txt。",
          next_step: "等待核查。",
          outcome: {
            summary: "写了 e2e-proof.txt。",
            changes: [{ kind: "file", ref: PROOF_FILE, summary: "新建的证明文件" }],
            deliverables: [{ kind: "path", ref: PROOF_FILE, label: "证明文件" }],
            validations: [{ command: `cat ${PROOF_FILE}`, outcome: "passed", summary: "文件写进去了" }],
          },
        },
      },
    };
  }
  return { text: "Done: e2e-proof.txt is written and the ticket is in review." };
}

function completion(body, turn, id) {
  const base = { id, object: "chat.completion", created: Math.floor(Date.now() / 1000), model: body.model ?? "fake-model" };
  const message = turn.tool
    ? { role: "assistant", content: null, tool_calls: [{ id: `call_${id}`, type: "function", function: { name: turn.tool, arguments: JSON.stringify(turn.args) } }] }
    : { role: "assistant", content: turn.text };
  return {
    ...base,
    choices: [{ index: 0, message, finish_reason: turn.tool ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
  };
}

function streamChunks(body, turn, id) {
  const base = { id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: body.model ?? "fake-model" };
  const delta = turn.tool
    ? { role: "assistant", tool_calls: [{ index: 0, id: `call_${id}`, type: "function", function: { name: turn.tool, arguments: JSON.stringify(turn.args) } }] }
    : { role: "assistant", content: turn.text };
  return [
    { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
    { ...base, choices: [{ index: 0, delta: {}, finish_reason: turn.tool ? "tool_calls" : "stop" }] },
    { ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } },
  ];
}

let counter = 0;
const server = createServer((request, response) => {
  if (request.method === "GET" && (request.url ?? "").endsWith("/models")) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ object: "list", data: [{ id: "fake-model", object: "model" }] }));
    return;
  }
  if (request.method !== "POST" || !(request.url ?? "").endsWith("/chat/completions")) {
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: { message: `not found: ${request.method} ${request.url}` } }));
    return;
  }
  let raw = "";
  request.setEncoding("utf8");
  request.on("data", (chunk) => { raw += chunk; });
  request.on("end", () => {
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "body is not JSON" } }));
      return;
    }
    counter += 1;
    const id = `fake${counter}`;
    const turn = nextTurn(body);
    const last = (body.messages ?? []).at(-1);
    record({
      request: counter, stream: Boolean(body.stream), lastRole: last?.role ?? null, tools: toolNames(body).length,
      reply: turn.tool ?? "text", ...(last?.role === "tool" ? { toolResult: messageText(last).slice(0, 300) } : {}),
      ...(turn.text ? { text: turn.text.slice(0, 300) } : {}),
    });
    if (body.stream) {
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      for (const chunk of streamChunks(body, turn, id)) response.write(`data: ${JSON.stringify(chunk)}\n\n`);
      response.end("data: [DONE]\n\n");
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(completion(body, turn, id)));
  });
});

// Imported by a test: only serve when run as a script.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  server.listen(port, "127.0.0.1", () => {
    console.log(`fake model listening on http://127.0.0.1:${port}/v1`);
  });
}
