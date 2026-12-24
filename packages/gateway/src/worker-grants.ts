import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { WorkerGrant } from "@pi-lead-child/store";

// An operator-owned grant file is independent of the client/admin pairing API.
// No global credential, no worker self-registration and no default remote access.
export function workerGrant(file: string, token: string | null) {
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  const digest = createHash("sha256").update(token).digest("hex");
  const rows = JSON.parse(readFileSync(file, "utf8")) as (WorkerGrant & { sha256: string })[];
  if (!Array.isArray(rows) || !rows.every(r => r && typeof r.id === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(r.id)
    && (r.requireApproval === undefined || typeof r.requireApproval === "boolean")
    && Number.isSafeInteger(r.run) && r.run > 0 && typeof r.publish === "boolean" && /^[a-f0-9]{64}$/.test(r.sha256))) return null;
  const matches = rows.filter(r => r.sha256 === digest);
  if (matches.length !== 1) return null;
  const grant = matches[0]!;
  const targets = rows.filter(r => r.run === grant.run).map(r => r.id);
  if (new Set(targets).size !== targets.length) return null;
  return { grant, targets };
}
