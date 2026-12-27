import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { SSH_PI_VERSION } from "@pi-lead-child/engine";

export const managedDependencies = {
  "better-sqlite3": "12.11.1",
  "@earendil-works/pi-coding-agent": SSH_PI_VERSION,
  "@earendil-works/pi-ai": SSH_PI_VERSION,
  "@anthropic-ai/sandbox-runtime": "0.0.81",
};

// The stock npm package lacks the mount-point handoff used by the Linux
// sandbox. Ship only the patched JS from our release, never native binaries.
// Pin both sides so dependency drift fails before activating the new slot.
const stock = "3880ba176ec09e5fdda364b1135fbccd291df5dcd9dd1c3c70da02e15f4f6621";
const patched = "3cc88e913990efcc8f18a8661f63c9983cab545e8eb8e99ceec53acb2eb76e93";
const helper = "@anthropic-ai/sandbox-runtime/dist/sandbox/linux-sandbox-utils.js";

export function managedSandbox(): string {
  const bytes = readFileSync(createRequire(import.meta.url).resolve(helper));
  if (createHash("sha256").update(bytes).digest("hex") !== patched) throw new Error("gatewayPackage");
  return bytes.toString("base64");
}

export const stageSandbox = String.raw`modules=tmp/'node_modules'
helper=modules/'${helper}'
if helper.is_symlink() or modules.resolve() not in helper.resolve().parents:raise ValueError('unsafe helper')
original=hashlib.sha256(helper.read_bytes()).hexdigest()
replacement=base64.b64decode(payload,validate=True)
if original not in ('${stock}','${patched}') or hashlib.sha256(replacement).hexdigest()!='${patched}':
    raise ValueError('unexpected sandbox helper')
if original!='${patched}':helper.write_bytes(replacement)`;

export const checkSandbox = `import {takeBwrapMountPoints} from "${helper}";
if (!Array.isArray(takeBwrapMountPoints())) throw Error("sandbox helper");`;
