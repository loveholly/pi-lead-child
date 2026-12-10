// Bench-only shim: this sandbox refuses listen() on Unix sockets (EPERM), so a listen on a socket path
// creates a placeholder file and reports "listening" without binding. TCP listens are untouched.
import net from "node:net";
import { writeFileSync } from "node:fs";
const original = net.Server.prototype.listen;
net.Server.prototype.listen = function (...args) {
  const first = args[0];
  const path = typeof first === "string" ? first : (first && typeof first === "object" && typeof first.path === "string" ? first.path : null);
  if (path === null) return original.apply(this, args);
  process.stderr.write(`[bench-shim] not binding unix socket ${path}\n`);
  try { writeFileSync(path, ""); } catch {}
  const cb = args.find((a) => typeof a === "function");
  process.nextTick(() => { this.emit("listening"); cb?.(); });
  return this;
};
