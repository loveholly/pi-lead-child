import { ProviderGrants, type ProviderGrant } from "@pi-lead-child/protocol";
import { Value } from "typebox/value";
import { createServer } from "node:https";
import type { Server as HttpServer, IncomingMessage, ServerResponse } from "node:http";
import type { TLSSocket } from "node:tls";
import type { Socket } from "node:net";
import { randomBytes, randomInt, X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DEFAULT_SCOPES, getBinding, type Binding, type Db } from "@pi-lead-child/store";
import {
  deviceCert,
  hash,
  newAuthority,
  pin,
  serverIdentity,
  verifyDevice,
  type Authority,
} from "./phone-certs.js";
import { lanIPv4Addresses } from "./lan-endpoints.js";
import { encodeQrMatrix } from "./pairing-invitation.js";

type Pending = {
  id: string;
  secret: string;
  name: string;
  expires: number;
  uri?: string;
  grants?: ProviderGrant[];
  pub?: string;
  code?: string;
  approved?: boolean;
  done?: boolean;
  qr?: ReturnType<typeof encodeQrMatrix>;
};
type Command = { grants?: ProviderGrant[]; op: string; endpoint?: string; id?: string; code?: string; name?: string };
const prefix = "phone:";
const untrusted = /^\/v1\/(?:local|operator|admin|worker|paired\/(?:loopback|redeem|connect))(?:\/|$)/;
function respond(res: ServerResponse, status: number, value: unknown = {}) {
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(value));
}
function endpointOf(value: string) {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    !/^[a-z0-9][a-z0-9.-]{0,252}$/.test(url.hostname) ||
    url.hostname === "0.0.0.0" ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password ||
    Number(url.port || 443) < 1024
  )
    throw Error("endpoint");
  return url;
}

// The phone listener never forwards an unverified socket to the control plane.
// No client-supplied headers carry identity. A device needs both its TLS key
// and a token whose hash cannot be used by the ordinary bearer-token lookup.
export class PhoneAccess {
  private readonly file: string;
  private config?: Authority;
  private pending?: Pending;
  private server?: ReturnType<typeof createServer>;
  private changing = false;
  private sockets = new Map<Socket, number>();
  private peers = new WeakMap<IncomingMessage, Binding>();
  constructor(
    private db: Db,
    dir: string,
    private api: HttpServer,
  ) {
    this.file = join(dir, "phone-access", "authority.json");
  }
  async restore() {
    if (!existsSync(this.file)) return;
    const cfg: Authority = JSON.parse(readFileSync(this.file, "utf8"));
    this.config = cfg;
    if (cfg.enabled) await this.listen(cfg);
  }
  private save(cfg: Authority) {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const file = this.file + "." + randomBytes(8).toString("hex");
    writeFileSync(file, JSON.stringify(cfg), { mode: 0o600, flag: "wx" });
    renameSync(file, this.file);
    this.config = cfg;
  }
  private list() {
    return this.db
      .prepare(
        "SELECT id, display_name AS name, last_seen_at AS seen, scopes FROM bindings WHERE token_hash GLOB 'phone:*' AND status='active' ORDER BY id DESC",
      )
      .all().map(row=>{
        const {scopes,...device}=row as {id:number;name:string;seen:string|null;scopes:string};
        const grants=JSON.parse(scopes);
        return Value.Check(ProviderGrants,grants)?{...device,grants}:device;
      });
  }
  private async enable(endpoint: string) {
    const url = endpointOf(endpoint);
    if (this.server && this.config?.endpoint !== url.origin) throw Error("disable first");
    if (this.server) return;
    if (this.changing) throw Error("busy");
    this.changing = true;
    try {
      const host = url.hostname;
      const listen = host === "127.0.0.1" || lanIPv4Addresses().includes(host) ? host : "0.0.0.0";
      const cfg = this.config
        ? { ...this.config, endpoint: url.origin, listen, enabled: true }
        : newAuthority(url.origin, listen);
      await this.listen(cfg);
      try {
        this.save(cfg);
      } catch (error) {
        this.close();
        throw error;
      }
    } finally {
      this.changing = false;
    }
  }
  isDevice(id: number) {
    return !!getBinding(this.db, id)?.token_hash?.startsWith(prefix);
  }
  async manage(input: Command) {
    if (this.changing) throw Error("busy");
    if (this.pending && this.pending.expires <= Date.now()) this.pending = undefined;
    const p = this.pending;
    if (input.op === "invite") {
      const name = input.name?.trim();
      if (!name || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) throw Error("name");
      if (input.grants !== undefined && !Value.Check(ProviderGrants,input.grants)) throw Error("grants");
      await this.enable(input.endpoint!);
      const cfg = this.config!;
      const id = randomBytes(16).toString("hex"),
        secret = randomBytes(32).toString("hex");
      this.pending = { id, secret, name, grants:input.grants, expires: Date.now() + 900_000 };
      const uri =
        "plc-pair://device?" + new URLSearchParams({ v: "1", endpoint: cfg.endpoint, pin: pin(cfg), id, secret });
      if(input.grants){
        this.pending.uri=uri.replace("://device?","://provider?")+"&grants="+input.grants.join(",");
        return {id,uri:this.pending.uri,expires:this.pending.expires};
      }
      this.pending.qr = encodeQrMatrix(uri);
      return { id, uri, qr: this.pending.qr, expires: this.pending.expires };
    }
    if (input.op === "status")
      return {
        enabled: !!this.server,
        endpoint: this.config?.endpoint,
        addresses: lanIPv4Addresses(),
        devices: this.list(),
        pending: p && {
          id: p.id,
          name: p.name,
          expires: p.expires,
          qr: p.qr,
          grants:p.grants,uri:p.uri,
          code: p.code,
          approved: p.approved,
          done: p.done,
        },
      };
    if (input.op === "disable") {
      if (this.config) this.save({ ...this.config, enabled: false });
      this.close();
      return {};
    }
    if (!p || p.id !== input.id || p.done) throw Error("expired");
    if (input.op === "cancel") {
      this.pending = undefined;
      return {};
    }
    if (input.op === "approve" && p.pub && p.code && input.code === p.code) {
      p.approved = true;
      return {};
    }
    throw Error("invalid");
  }

  private async enroll(req: IncomingMessage, res: ServerResponse) {
    const pending = this.pending;
    if (!pending || pending.done || pending.expires <= Date.now()) return respond(res, 403);
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 4096) return respond(res, 413);
    }
    const { id, secret, pub, proof, grants } = JSON.parse(body);
    if (
      this.pending !== pending ||
      pending.done ||
      pending.expires <= Date.now() ||
      JSON.stringify(grants) !== JSON.stringify(pending.grants) ||
      id !== pending.id ||
      secret !== pending.secret ||
      typeof pub !== "string" ||
      typeof proof !== "string" ||
      (pending.pub && pending.pub !== pub) ||
      !verifyDevice(id, secret, pub, proof)
    )
      return respond(res, 403);
    if (!pending.pub) {
      if (this.db.prepare("SELECT 1 FROM bindings WHERE token_hash GLOB ?").get(prefix + hash(pub) + ":*"))
        return respond(res, 403);
      pending.qr = undefined;
      pending.uri = undefined;
      pending.pub = pub;
      pending.code = String(randomInt(100000, 1000000));
    }
    if (!pending.approved) return respond(res, 202, { code: pending.code });
    const token = randomBytes(32).toString("hex");
    const cert = deviceCert(this.config!, pub);
    const scopes = pending.grants ?? DEFAULT_SCOPES;
    const row = this.db
      .prepare(
        "INSERT INTO bindings(kind,display_name,token_hash,scopes,origin) VALUES ('companion',?,?,?,'phone_qr')",
      )
      .run(pending.name, prefix + hash(pub) + ":" + hash(token), JSON.stringify(scopes));
    pending.done = true;
    pending.secret = "";
    respond(res, 201, {
      cert,
      token,
      binding: { id: Number(row.lastInsertRowid), kind: "companion", name: pending.name, scopes },
    });
  }

  binding(req: IncomingMessage) {
    return this.peers.get(req);
  }
  matches(req: IncomingMessage, binding: Binding) {
    const peer = this.binding(req);
    return peer ? peer.id === binding.id : !binding.token_hash?.startsWith(prefix);
  }
  private authorize(req: IncomingMessage, ticket = false) {
    const socket = req.socket as TLSSocket;
    if (!socket.authorized) return;
    const raw = socket.getPeerCertificate()?.raw;
    if (!raw) return;
    const cert = new X509Certificate(raw);
    if (Date.parse(cert.validTo) <= Date.now()) return;
    const pub = cert.publicKey.export({ type: "spki", format: "der" }).toString("base64");
    const key = prefix + hash(pub) + ":";
    const token = req.headers.authorization?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
    if (!ticket && !token) return;
    const binding = this.db
      .prepare("SELECT * FROM bindings WHERE status='active' AND token_hash GLOB ?")
      .get(key + (ticket ? "*" : hash(token!))) as Binding | undefined;
    if (!binding) return;
    this.db.prepare("UPDATE bindings SET last_seen_at=datetime('now') WHERE id=?").run(binding.id);
    this.peers.set(req, binding);
    this.sockets.set(socket, binding.id);
    return { pub, cert };
  }
  private async listen(cfg: Authority) {
    const url = endpointOf(cfg.endpoint);
    const identity = serverIdentity(cfg);
    // Registration and business traffic share one port. Only registration
    // can proceed without a client certificate, never the HTTP/WS handlers.
    const tls = createServer(
      {
        ...identity,
        requestCert: true,
        rejectUnauthorized: false,
        minVersion: "TLSv1.2",
        handshakeTimeout: 10000,
        requestTimeout: 15000,
        headersTimeout: 12000,
      },
      (req, res) => {
        try {
          const path = new URL(req.url ?? "/", url).pathname;
          if (req.headers.host !== url.host || req.headers.origin) return respond(res, 403);
          if (path === "/v1/mobile/enroll" && req.method === "POST") {
            void this.enroll(req, res).catch(() => respond(res, 400));
            return;
          }
          const peer = this.authorize(req);
          if (!peer) return respond(res, 401);
          if (path === "/v1/mobile/renew" && req.method === "POST") {
            if (Date.parse(peer.cert.validTo) - Date.now() > 30 * 86400000) return respond(res, 200);
            return respond(res, 200, { cert: deviceCert(cfg, peer.pub) });
          }
          if (!path.startsWith("/v1/") || untrusted.test(path) || !req.url?.startsWith("/v1/"))
            return respond(res, 403);
          // Capability certificates have no session, event stream or administration access.
          if (!JSON.parse(this.binding(req)!.scopes).includes("chat") &&
            !["/v1/paired/me","/v1/memory/notes/search","/v1/memory/notes/append","/v1/provider/models","/v1/provider/infer"].includes(path))
            return respond(res,403);
          this.api.emit("request", req, res);
        } catch {
          respond(res, 400);
        }
      },
    );
    tls.maxConnections = 96;
    // Rotate the server leaf without invalidating the CA pinned on existing phones.
    let renewed = Date.now();
    const rotate = setInterval(() => {
      if (Date.now() - renewed < 300 * 86400000) return;
      try {
        tls.setSecureContext(serverIdentity(cfg));
        renewed = Date.now();
      } catch {
        /* retry tomorrow */
      }
    }, 86400000);
    rotate.unref();
    tls.once("close", () => clearInterval(rotate));
    tls.on("secureConnection", (socket) => {
      this.sockets.set(socket, 0);
      socket.once("close", () => this.sockets.delete(socket));
    });
    tls.on("upgrade", (req, socket, head) => {
      try {
        const target = new URL(req.url ?? "/", url);
        if (
          req.headers.host !== url.host ||
          req.headers.origin ||
          target.pathname !== "/v1/paired/events" ||
          !target.searchParams.has("ticket") ||
          !this.authorize(req, true) || !JSON.parse(this.binding(req)!.scopes).includes("chat")
        ) {
          socket.destroy();
          return;
        }
        this.api.emit("upgrade", req, socket, head);
      } catch {
        socket.destroy();
      }
    });
    await new Promise<void>((resolve, reject) => {
      tls.once("error", (err) => {
        clearInterval(rotate);
        reject(err);
      });
      tls.listen(Number(url.port), cfg.listen, () => {
        this.server = tls;
        resolve();
      });
    });
  }
  disconnect(id: number) {
    for (const [socket, owner] of this.sockets) if (owner === id) socket.destroy();
  }
  close() {
    this.pending = undefined;
    for (const socket of this.sockets.keys()) socket.destroy();
    this.server?.close();
    this.server = undefined;
  }
}
