// 启动冒烟的截图（工单 #810）：窗口隐藏时先显示，截到空图时再截，一直空时写 capture-error.txt，不写空的 window.png。
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { captureWindow, smokeDir, writeSmokeResult, type SmokeWindow } from "../src/smoke.js";

function fakeWindow(images: Array<{ png: string; empty?: boolean }>, visible = false) {
  let shown = visible;
  const show = vi.fn(() => { shown = true; });
  const window: SmokeWindow = {
    isDestroyed: () => false,
    isVisible: () => shown,
    show,
    getTitle: () => "Nina",
    webContents: {
      getURL: () => "http://127.0.0.1:47130/",
      capturePage: async () => {
        const next = images.length > 1 ? images.shift()! : images[0]!;
        return { toPNG: () => Buffer.from(next.png), isEmpty: () => next.empty ?? false };
      },
    },
  };
  return { window, show };
}

const result = { outcome: "gateway" as const, gatewayUrl: "http://127.0.0.1:47130", error: null, platform: "linux" as const, version: "1.21.0" };

describe("the smoke screenshot", () => {
  it("shows a hidden window and takes the first image that is not empty", async () => {
    const { window, show } = fakeWindow([{ png: "", empty: true }, { png: "", empty: true }, { png: "frame" }]);
    expect((await captureWindow(window, 5, 0))?.toString()).toBe("frame");
    expect(show).toHaveBeenCalledTimes(1);
  });

  it("writes capture-error.txt and no window.png when the window stays empty", async () => {
    const out = tempDir("plc-desktop-smoke-");
    const { window } = fakeWindow([{ png: "", empty: true }], true);
    await writeSmokeResult(out, result, window, (w) => captureWindow(w, 3, 0));
    expect(existsSync(join(out, "window.png"))).toBe(false);
    expect(readFileSync(join(out, "capture-error.txt"), "utf8")).toContain("empty");
    expect(JSON.parse(readFileSync(join(out, "result.json"), "utf8"))).toMatchObject({ outcome: "gateway", title: "Nina" });
  });

  it("smokes only with an absolute directory", () => {
    expect(smokeDir({ BYTEZARD_SHELL_SMOKE: "/tmp/x" })).toBe("/tmp/x");
    expect(smokeDir({ BYTEZARD_SHELL_SMOKE: "x" })).toBeNull();
    expect(smokeDir({})).toBeNull();
  });
});
