import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tempDir } from "@pi-lead-child/core/testing";

describe("Linux installer ownership", () => {
  for (const marker of ["primary.import-complete", "primary.import-pending", null]) {
    it("checks " + (marker ?? "an independent installation") + " before changing the host", () => {
      const dir = tempDir("plc-install-owner-");
      if (marker) writeFileSync(join(dir, marker), "fixture");
      const source = readFileSync(new URL("../install.sh", import.meta.url), "utf8");
      const end = source.indexOf('BIN_DIR="$HOME_DIR/.local/bin"');
      expect(end).toBeGreaterThan(0);
      const prefix = 'uname() { if [ "$1" = -s ]; then echo Linux; else echo aarch64; fi; }\n';
      const result = spawnSync("bash", ["-c", prefix + source.slice(0, end), "install.sh", "--no-service", "--no-desktop"], {
        env: { ...process.env, HOME: dir, PLC_DATA_DIR: dir, PLC_ALLOW_ROOT: "1" }, encoding: "utf8",
      });
      if (marker) expect(result.stderr).toContain("managed Gateway");
      expect(result.status).toBe(marker ? 1 : 0);
    });
  }
});
