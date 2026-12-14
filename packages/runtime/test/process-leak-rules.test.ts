// 测试进程检查的判定规则（testing/process-leaks.ts 的 selectTestProcesses、selectAbandonedProcesses），喂假的进程表。
// 不运行 ps：受限沙箱里 ps 被拒绝，process-leaks.test.ts 起真实进程的用例只能在本机终端和 CI 里跑，这里的规则哪里都能验证。
// 回归（2026-12-14）：机器上留了 5 个 `sh <临时目录>/fake-ssh.sh`，父进程是 git fetch，测试目录早就删了，最久的跑了 31 天。
// 以前只从 node 进程开始认，这些 sh 进程一个都认不出来。
import { describe, expect, it } from "vitest";
import { selectAbandonedProcesses, selectTestProcesses, type ProcessRow } from "../testing/process-leaks.js";

const HERE = process.pid;
const DIR = "/tmp/claude-501/plc-start-shutdown-abc123";

function row(pid: number, ppid: number, command: string, pgid = pid): ProcessRow {
  return { pid, ppid, pgid, command };
}

// 事故现场的进程树：git fetch 成了孤儿（父进程是 1），它拉起的假 ssh 在等 gate，假 ssh 每 50 毫秒起一个 sleep。
const incident: ProcessRow[] = [
  row(500, 1, `git -C ${DIR}/repo.plc-workspaces/item-1-a1b2c3 fetch origin`, 500),
  row(501, 500, `sh ${DIR}/fake-ssh.sh git@git.example.invalid git-upload-pack 'acme/x.git'`, 500),
  row(502, 501, "sleep 0.05", 500),
];

const pids = (found: Array<{ pid: number }>) => found.map((target) => target.pid).sort((a, b) => a - b);

describe("the processes that belong to a test's folders", () => {
  it("include a shell that runs a script from the folder, and the sleeps it starts", () => {
    expect(pids(selectTestProcesses(incident, new Map(), [DIR]))).toEqual([501, 502]);
  });

  it("include a program that lives in the folder, such as a fake bun with #!/bin/sh", () => {
    const rows = [row(510, 1, `/bin/sh ${DIR}/bun-home/bin/bun install --frozen-lockfile`), row(511, 1, `${DIR}/bin/fake-cli --x`)];
    expect(pids(selectTestProcesses(rows, new Map(), [DIR]))).toEqual([510, 511]);
  });

  it("include git that this process started when its command line names the folder", () => {
    const rows = [row(520, HERE, `git -C ${DIR}/repo fetch origin`, HERE), row(521, 520, `sh ${DIR}/fake-ssh.sh host`, HERE)];
    expect(pids(selectTestProcesses(rows, new Map(), [DIR]))).toEqual([520, 521]);
  });

  it("include a node process whose working folder or command line is in the folder, as before", () => {
    const rows = [row(530, 1, "/usr/local/bin/node /r/launcher-shim.mjs"), row(531, 1, `/usr/local/bin/node /r/fake-codex.ts --cd ${DIR}/w`)];
    expect(pids(selectTestProcesses(rows, new Map([[530, `${DIR}/launch`]]), [DIR]))).toEqual([530, 531]);
  });

  it("leave out an editor or tail that someone else opened on a file in the folder", () => {
    const rows = [row(540, 1, `vim ${DIR}/fake-ssh.sh`), row(541, 1, `tail -f ${DIR}/daemon.log`), row(542, 1, `sh -c cat ${DIR}/x`)];
    expect(selectTestProcesses(rows, new Map(), [DIR])).toEqual([]);
  });

  it("leave out a folder whose name only starts the same", () => {
    expect(selectTestProcesses([row(550, 1, `sh ${DIR}9/fake-ssh.sh`)], new Map(), [DIR])).toEqual([]);
  });

  it("match the folder in both spellings of the macOS temp folder", () => {
    const rows = [row(560, 1, "sh /private/var/folders/ab/T/plc-x1/fake-ssh.sh")];
    expect(pids(selectTestProcesses(rows, new Map(), ["/var/folders/ab/T/plc-x1"]))).toEqual([560]);
  });
});

describe("abandoned test processes", () => {
  const roots = ["/var/folders/ab/T", "/private/var/folders/ab/T", "/tmp", "/private/tmp"];

  it("are the shells that run a script from a deleted plc-* temp folder, with their sleeps, as in the incident", () => {
    const found = selectAbandonedProcesses(incident, roots, () => false);
    expect(pids(found)).toEqual([501, 502]);
  });

  it("are not processes whose folder still exists", () => {
    expect(selectAbandonedProcesses(incident, roots, () => true)).toEqual([]);
  });

  it("are found under any temp folder spelling, and only under the first plc-* folder in the path", () => {
    const existing = new Set(["/tmp/claude-501/plc-scratch"]);
    const rows = [
      row(600, 1, "/bin/sh /var/folders/zz/T/plc-deps-bun-home-x/bin/bun install"),
      row(601, 1, "sh /tmp/claude-501/plc-scratch/ticket-1/plc-old/run.sh"),
      row(602, 1, "sh /Users/alice/plc-notes/run.sh"),
      row(603, 1, "sh /var/folders/ab/T/plc-gone/fake-ssh.sh"),
      row(604, 1, "git -C /var/folders/ab/T/plc-gone/repo fetch"),
    ];
    const found = selectAbandonedProcesses(rows, roots, (dir) => existing.has(dir));
    expect(pids(found)).toEqual([600, 603]);
  });
});
