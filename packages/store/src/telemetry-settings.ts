// Local telemetry settings (protocol's telemetry.ts, docs/telemetry-design.md section 8.1). One kv row,
// telemetry.settings, shared by all devices. This file only reads and writes the row: permission and notices are in
// engine's ui-actions/telemetry.ts. A missing or broken row reads as the defaults.
import { DEFAULT_TELEMETRY_SETTINGS, normalizeTelemetrySettings, type TelemetrySettingsDto } from "@pi-lead-child/protocol";
import type { Db } from "./db.js";

export const TELEMETRY_SETTINGS_KEY = "telemetry.settings";

export function getTelemetrySettings(db: Db): TelemetrySettingsDto {
  const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(TELEMETRY_SETTINGS_KEY) as { value: string } | undefined;
  if (!row) return structuredClone(DEFAULT_TELEMETRY_SETTINGS);
  try {
    return normalizeTelemetrySettings(JSON.parse(row.value) as unknown);
  } catch {
    return structuredClone(DEFAULT_TELEMETRY_SETTINGS);
  }
}

/** Writes the settings (engine's telemetry_settings.set calls it). */
export function writeTelemetrySettings(db: Db, settings: TelemetrySettingsDto): void {
  db.prepare(
    `INSERT INTO kv (key, value, updated_at) VALUES (?, ?, datetime('now'))
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
  ).run(TELEMETRY_SETTINGS_KEY, JSON.stringify(normalizeTelemetrySettings(settings)));
}
