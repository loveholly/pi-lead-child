import type { ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { pipeline } from "node:stream/promises";
import type { LeadModelOption, SharedModel } from "@pi-lead-child/protocol";
import { send, type Identity } from "./provider-client.js";
import { hash } from "./phone-certs.js";

type Source = { id: string; name: string; identity: Identity; catalog: SharedModel[] };
export const inferencePaths = {
  "openai-completions": "chat/completions",
  "openai-responses": "responses",
  "anthropic-messages": "v1/messages",
};
export class ProviderModels {
  private readonly key = randomBytes(32).toString("hex");
  constructor(private sources: () => Source[]) {}
  private *entries() {
    for (const peer of this.sources())
      for (const model of peer.catalog) {
        const provider =
          "gateway-" + peer.id.slice(0, 8) + hash(peer.id + "/" + model.provider + "/" + model.api).slice(0, 8);
        yield { provider, peer, model };
      }
  }
  options(): LeadModelOption[] {
    return [...this.entries()].map(({ provider, model, peer }) => ({
      provider,
      id: model.id,
      model: provider + "/" + model.id,
      name: peer.name + " · " + model.provider + "/" + model.id,
      image: model.image,
      prefix: null,
      source: peer.name,
      efforts: [],
      defaultEffort: null,
      blockedUntil: null,
    }));
  }
  config(name: string, port: number) {
    const entries = [...this.entries()].filter((e) => e.provider === name);
    if (!entries.length || !port) return;
    return {
      api: entries[0].model.api,
      baseUrl: "http://127.0.0.1:" + port + "/v1/local/inference/" + name,
      apiKey: { value: this.key },
      discover: false,
      models: entries.map(({ model }) => ({
        id: model.id,
        input: model.image ? (["text", "image"] as ("text" | "image")[]) : (["text"] as "text"[]),
      })),
    };
  }
  authorized(token: unknown) {
    return token === this.key;
  }
  async relay(name: string, path: string, body: Record<string, unknown>, res: ServerResponse) {
    const entry = [...this.entries()].find((e) => e.provider === name && e.model.id === body.model);
    if (!entry || inferencePaths[entry.model.api] !== path) throw Error("route");
    const controller = new AbortController();
    const abort = () => controller.abort();
    res.once("close", abort);
    try {
      const { peer, model } = entry;
      const upstream = await send(
        peer.identity,
        "/v1/provider/infer",
        { provider: model.provider, body },
        AbortSignal.any([controller.signal, AbortSignal.timeout(300000)]),
      );
      if (upstream.statusCode !== 200) {
        upstream.destroy();
        throw Error("inference");
      }
      res.writeHead(200, {
        "cache-control": "no-store",
        "content-type": upstream.headers["content-type"]?.startsWith("text/event-stream")
          ? "text/event-stream"
          : "application/json",
      });
      await pipeline(upstream, res);
    } finally {
      res.off("close", abort);
    }
  }
}
