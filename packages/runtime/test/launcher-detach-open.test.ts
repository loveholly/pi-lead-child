import { expect, it, vi } from "vitest";
import { LaunchedProcess } from "../src/launcher.js";

const close = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("node:fs/promises", async original => ({
  ...await original<typeof import("node:fs/promises")>(),
  open: async () => ({ close }),
}));

it("closes an output file if ownership is handed off while open is pending", async () => {
  const child = new LaunchedProcess({
    identity: { version: 1, pid: 1, childPid: null, dir: "test", controlPath: "", token: "test" },
    shim: null, control: null, spawnError: null, hasStdin: false, removeDirOnClose: false,
  });
  child.detach();
  await new Promise(resolve => setImmediate(resolve));
  expect(close).toHaveBeenCalledTimes(1);
});
