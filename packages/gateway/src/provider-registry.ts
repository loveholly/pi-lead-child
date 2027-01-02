import { randomBytes, X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Value } from "typebox/value";
import {
  ProviderGrants,
  ProviderCommandSchema,
  RemoteNotesSchema,
  RemoteNoteAppendSchema,
  RemoteNoteQuerySchema,
  SharedModels,
  type ProviderSummary,
  type ProviderCommand,
  type RemoteNote,
  type SharedModel,
} from "@pi-lead-child/protocol";
import { beginPair, rpc, type Identity } from "./provider-client.js";
import { pin } from "./phone-certs.js";
import { ProviderModels } from "./provider-models.js";

type Peer = Pick<ProviderSummary, "name" | "id" | "mode" | "models" | "grants"> & {
  identity: Identity;
  catalog: SharedModel[];
};
type Review = { query: string; expires: number; approved?: true };
export class ProviderRegistry {
  private readonly file: string;
  private peers: Peer[] = [];
  private pending?: Awaited<ReturnType<typeof beginPair>>;
  private status = new Map<string, boolean>();
  private reviews = new Map<string, Review>();
  private busy = false;
  readonly routes = new ProviderModels(() => this.peers.filter((p) => p.models));
  constructor(private dir: string) {
    this.file = join(dir, "gateway-providers", "credentials.json");
    if (existsSync(this.file)) {
      try {
        const peers = JSON.parse(readFileSync(this.file, "utf8"));
        if (
          !Array.isArray(peers) ||
          peers.length > 12 ||
          !peers.every(
            (p) =>
              typeof p?.identity?.endpoint === "string" &&
              new URL(p.identity.endpoint).origin === p.identity.endpoint &&
              p.identity.endpoint.startsWith("https://") &&
              typeof p.name === "string" &&
              /^[a-f0-9]{32}$/.test(p.id) &&
              ["manual", "ask", "auto"].includes(p.mode) &&
              typeof p.models === "boolean" &&
              Value.Check(ProviderGrants, p.grants) &&
              (!p.models || p.grants.includes("models:use")) &&
              Value.Check(SharedModels, p.catalog),
          )
        )
          throw Error();
        this.peers = peers;
      } catch {
        this.unavailable = true;
      }
    }
  }
  // A corrupt optional registry must not take down the local session or be overwritten.
  private unavailable = false;
  private save(peers: Peer[]) {
    if (this.unavailable) throw Error("invalid registry");
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = this.file + "." + randomBytes(12).toString("hex");
    writeFileSync(tmp, JSON.stringify(peers), { flag: "wx", mode: 0o600 });
    renameSync(tmp, this.file);
    this.peers = peers;
  }
  private review(id: string) {
    const value = this.reviews.get(id);
    if (value && value.expires > Date.now()) return value;
    this.reviews.delete(id);
  }
  list(): ProviderSummary[] {
    if (this.unavailable) throw Error("invalid registry");
    return this.peers.map(({ id, name, grants, identity, mode, models, catalog }) => {
      const review = this.review(id);
      return {
        id,
        name,
        grants,
        endpoint: identity.endpoint,
        mode,
        models,
        modelCount: catalog.length,
        online: this.status.get(id),
        query: review?.approved ? undefined : review?.query,
      };
    });
  }
  challenge() {
    if (this.pending && Date.now() < this.pending.expires) return this.pending.code;
    this.pending = undefined;
  }
  async manage(cmd: ProviderCommand): Promise<{ code?: string; notes?: RemoteNote[] }> {
    if (this.busy || this.unavailable || !Value.Check(ProviderCommandSchema, cmd)) throw Error("unavailable");
    this.busy = true;
    try {
      if (cmd.op === "pair") {
        if (this.challenge() || !cmd.uri || !cmd.name || !cmd.grants || this.peers.length >= 12)
          throw Error("pair");
        const file = join(this.dir, "phone-access", "authority.json");
        const ownPin = existsSync(file) ? pin(JSON.parse(readFileSync(file, "utf8"))) : undefined;
        this.pending = await beginPair(cmd.uri, cmd.name.trim(), cmd.grants, ownPin);
        return { code: this.pending.code };
      }
      if (cmd.op === "cancel") {
        this.pending = undefined;
        return {};
      }
      if (cmd.op === "finish") {
        if (!cmd.code || cmd.code !== this.challenge() || !this.pending) throw Error("code");
        const value = await this.pending.finish();
        this.pending = undefined;
        const p: Peer = {
          ...value,
          id: randomBytes(16).toString("hex"),
          mode: "manual",
          models: false,
          catalog: [],
        };
        this.save([...this.peers, p]);
        await this.probe(p);
        return {};
      }
      const p = this.peers.find((row) => row.id === cmd.id);
      if (!p) throw Error("missing");
      const id = p.id;
      if (cmd.op === "remove") {
        this.save(this.peers.filter((row) => row !== p));
        this.reviews.delete(id);
        this.status.delete(id);
      } else if (cmd.op === "refresh") {
        await this.probe(p);
      } else if (cmd.op === "configure") {
        if (cmd.mode && !p.grants.includes("memory:read")) throw Error("read");
        if (cmd.models && !p.grants.includes("models:use")) throw Error("models");
        const next = { ...p, mode: cmd.mode ?? p.mode, models: cmd.models ?? p.models };
        if (cmd.models === true) {
          next.catalog = await this.models(p);
          this.status.set(id, true);
        }
        if (!next.models) next.catalog = [];
        this.save(this.peers.map((row) => (row === p ? next : row)));
        if (cmd.mode) this.reviews.delete(id);
      } else if (cmd.op === "approve" || cmd.op === "dismiss") {
        const review = this.review(id);
        if (!review || review.query !== cmd.query || review.approved || p.mode !== "ask")
          throw Error("query changed");
        if (cmd.op === "approve") review.approved = true;
        else this.reviews.delete(id);
      } else if (cmd.op === "search") {
        return { notes: await this.search(p, cmd.query ?? "", AbortSignal.timeout(9000)) };
      } else if (cmd.op === "append") {
        const body = { title: cmd.title, content: cmd.content, confirmed: cmd.confirmed };
        if (!p.grants.includes("memory:append") || !Value.Check(RemoteNoteAppendSchema, body))
          throw Error("append");
        const result = await rpc(p.identity, "/v1/memory/notes/append", body);
        if (!Number.isSafeInteger(result?.id)) throw Error("append");
      } else throw Error("invalid");
      return {};
    } finally {
      this.busy = false;
    }
  }
  private async models(p: Peer) {
    const result = await rpc(p.identity, "/v1/provider/models");
    if (!Value.Check(SharedModels, result)) throw Error("catalog");
    return result;
  }
  private async probe(p: Peer) {
    try {
      const { binding } = await rpc(p.identity, "/v1/paired/me");
      if (JSON.stringify(binding.scopes) !== JSON.stringify(p.grants)) throw Error("grant changed");
      if (Date.parse(new X509Certificate(p.identity.cert).validTo) - Date.now() <= 30 * 86400000) {
        const { cert } = await rpc(p.identity, "/v1/mobile/renew", {});
        if (cert) p.identity.cert = cert;
      }
      if (p.models) p.catalog = await this.models(p);
      this.save(this.peers);
      this.status.set(p.id, true);
    } catch {
      this.status.set(p.id, false);
    }
  }
  async maintain() {
    if (this.busy || !this.peers.length) return;
    this.busy = true;
    try {
      await Promise.all(this.peers.map((p) => this.probe(p)));
    } finally {
      this.busy = false;
    }
  }
  private async search(p: Peer, query: string, signal: AbortSignal) {
    if (!p.grants.includes("memory:read") || !Value.Check(RemoteNoteQuerySchema, { query })) throw Error("query");
    try {
      const result = await rpc(p.identity, "/v1/memory/notes/search", { query }, signal);
      if (!Value.Check(RemoteNotesSchema, result) || !this.peers.includes(p)) throw Error("notes");
      this.status.set(p.id, true);
      return result.notes;
    } catch (e) {
      this.status.set(p.id, false);
      throw e;
    }
  }
  usesRemoteMemory() {
    return this.peers.some((p) => p.mode !== "manual" && p.grants.includes("memory:read"));
  }
  async recall(query: string) {
    let pending = false,
      failed = false;
    const notes: Array<RemoteNote & { source: string }> = [];
    if (!this.usesRemoteMemory() || !Value.Check(RemoteNoteQuerySchema, { query }))
      return { notes, pending, failed };
    const signal = AbortSignal.timeout(3000);
    const groups = await Promise.all(
      this.peers.map(async (p) => {
        if (p.mode === "manual" || !p.grants.includes("memory:read")) return [];
        if (p.mode === "ask") {
          const review = this.review(p.id);
          if (!review?.approved || review.query !== query) {
            if (!review) this.reviews.set(p.id, { query, expires: Date.now() + 600000 });
            pending = true;
            return [];
          }
          this.reviews.delete(p.id);
        }
        try {
          return (await this.search(p, query, signal)).map((note) => ({ ...note, source: p.name }));
        } catch {
          failed = true;
          return [];
        }
      }),
    );
    const seen = new Set<string>();
    // Interleave by rank so one large source cannot crowd out the others.
    for (let i = 0; i < 10; i++)
      for (const group of groups) {
        const note = group[i],
          key = note?.content.trim();
        if (!key || seen.has(key) || notes.length >= 6) continue;
        seen.add(key);
        notes.push({ source: note.source, title: note.title.slice(0, 200), content: key.slice(0, 1600) });
      }
    return { notes, pending, failed };
  }
}
