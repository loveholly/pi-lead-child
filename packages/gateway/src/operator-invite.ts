import { createPublicKey, verify } from "node:crypto";
import type { Db } from "@pi-lead-child/store";
import { createGatewayPairingInvitation } from "./pairing-invitation.js";

// Unique Ed25519 key per host. Only the public half belongs to the service account.
export function signedOperatorInvite(db: Db, publicKey: string, input: unknown, now = Date.now()) {
  if (!input || typeof input !== "object") return null;
  const { name, endpoint, nonce, time, signature } = input as Record<string, unknown>;
  if (typeof name !== "string" || !name.trim() || name.length > 80 || /[\x00-\x1f\x7f]/.test(name) ||
      typeof time !== "number" || !Number.isSafeInteger(time) || Math.abs(now - time) > 60_000 ||
      typeof nonce !== "string" || !/^[0-9a-f]{48}$/.test(nonce) || typeof signature !== "string" ||
      typeof endpoint !== "string") return null;
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "wss:" || url.origin !== endpoint || url.username || url.password) return null;
    const key = createPublicKey({ key: Buffer.from(publicKey, "base64"), type: "spki", format: "der" });
    const payload = JSON.stringify(["plc-invite-v1", name, endpoint, nonce, time]);
    if (key.asymmetricKeyType !== "ed25519" ||
        !verify(null, Buffer.from(payload), key, Buffer.from(signature, "base64"))) return null;
  } catch { return null; }

  return db.transaction(() => {
    db.prepare("DELETE FROM kv WHERE key GLOB 'operator.nonce.*' AND CAST(value AS INTEGER) < ?").run(now);
    const claimed = db.prepare("INSERT OR IGNORE INTO kv(key,value,updated_at) VALUES (?,?,datetime('now'))")
      .run("operator.nonce." + nonce, String(time + 60_000));
    if (!claimed.changes) return null;
    const { uri, expiresAt } = createGatewayPairingInvitation(db, {
      kind: "companion", name, endpoint, origin: "signed_invitation",
    });
    return { uri, expiresAt };
  })();
}
