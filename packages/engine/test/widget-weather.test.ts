import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { tempDir } from "@pi-lead-child/core/testing";
import { getWidget, getWidgetSource, listWidgets, openDb } from "@pi-lead-child/store";
import { createWidgetSourceRunner, runUiAction, sandboxWidgetCommand } from "../src/index.js";

const command = "plc:weather:48.8566,2.3522";
const response = (temp: number | null) => Response.json({ current: {
  temperature_2m: temp, apparent_temperature: 11, relative_humidity_2m: 70, precipitation_probability: 20,
} });
const shell = vi.fn(async () => { throw new Error("sandbox unavailable"); });
const run = sandboxWidgetCommand({ exec: shell }, "/tmp");
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

it("creates and refreshes a weather widget after reopen without running a shell", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(response(12)).mockResolvedValueOnce(response(14))
    .mockResolvedValueOnce(response(null));
  vi.stubGlobal("fetch", fetcher);
  const path = join(tempDir("plc-weather-"), "plc.db");
  let db = openDb(path);
  let now = new Date("2026-01-01T10:00:00Z");
  const create = () => runUiAction(db, {
    target: { type: "widget_board", id: "widgets" }, action: "create", caller: { kind: "user" }, now,
    services: { widgetCommands: run },
    input: { title: "Forecast", surface: {
      root: "tile", nodes: [{ id: "tile", type: "Tile", props: { value: { $data: "temperature" } } }],
      fallback_text: "{{temperature}} {{apparent}} {{humidity}} {{precipitation}}",
    }, source: { command, every_seconds: 900 } },
  });
  try {
    await create();
    const first = listWidgets(db)[0]!;
    expect(first.surface.fallbackText).toBe("12°C 11°C 70% 20%");
    const [url, options] = fetcher.mock.calls[0]!;
    expect(new URL(url).origin).toBe("https://api.open-meteo.com");
    expect(new URL(url).searchParams.get("latitude")).toBe("48.86");
    expect(new URL(url).searchParams.get("longitude")).toBe("2.35");
    expect(options.redirect).toBe("error");
    db.close();
    db = openDb(path);
    const runner = createWidgetSourceRunner(db, { runCommand: run, now: () => now });
    now = new Date("2026-01-01T10:14:59Z");
    await runner.tick();
    expect(fetcher).toHaveBeenCalledTimes(1);
    now = new Date("2026-01-01T10:15:00Z");
    await runner.tick();
    expect(getWidget(db, first.id)!.surface.fallbackText).toBe("14°C 11°C 70% 20%");
    now = new Date("2026-01-01T10:30:00Z");
    await runner.tick();
    expect(getWidgetSource(db, first.id)?.lastError).toBeTruthy();
    expect(getWidget(db, first.id)!.surface.fallbackText).toBe("14°C 11°C 70% 20%");
    expect(shell).not.toHaveBeenCalled();
  } finally { db.close(); }
});

it("rejects invalid coordinates and extra input without network or shell fallback", async () => {
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  for (const arg of ["-91,1", "0,181", "1,2; echo x", "1,2\n", "https://example.com/", "1,2?x", "1,NaN"]) {
    await expect(run("plc:weather:" + arg, 5)).rejects.toThrow(/坐标/);
  }
  expect(fetcher).not.toHaveBeenCalled();
  expect(shell).not.toHaveBeenCalled();
  await expect(run("echo ok", 5)).rejects.toThrow("sandbox unavailable");
  expect(shell).toHaveBeenCalledTimes(1);
});

it("refuses HTTP errors and oversized data", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("", { status: 429 }))
    .mockResolvedValueOnce(new Response("x".repeat(90000))));
  await expect(run(command, 5)).rejects.toThrow(/429/);
  await expect(run(command, 5)).rejects.toThrow(/过大/);
  expect(shell).not.toHaveBeenCalled();
});
