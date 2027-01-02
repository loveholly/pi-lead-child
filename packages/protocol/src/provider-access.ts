import { Value } from "typebox/value";
import { Type, type Static } from "typebox";

export const ProviderGrants = Type.Array(
  Type.Union([Type.Literal("memory:read"), Type.Literal("memory:append"), Type.Literal("models:use")]),
  { minItems: 1, maxItems: 3, uniqueItems: true },
);
export type ProviderGrant = Static<typeof ProviderGrants>[number];
export const ProviderCommandSchema = Type.Object(
  {
    op: Type.Union([
      Type.Literal("pair"),
      Type.Literal("finish"),
      Type.Literal("cancel"),
      Type.Literal("configure"),
      Type.Literal("refresh"),
      Type.Literal("search"),
      Type.Literal("append"),
      Type.Literal("approve"),
      Type.Literal("dismiss"),
      Type.Literal("remove"),
    ]),
    uri: Type.Optional(Type.String({ maxLength: 1200 })),
    name: Type.Optional(Type.String({ maxLength: 60 })),
    id: Type.Optional(Type.String({ pattern: "^[a-f0-9]{32}$" })),
    code: Type.Optional(Type.String({ pattern: "^[0-9]{6}$" })),
    grants: Type.Optional(ProviderGrants),
    mode: Type.Optional(Type.Union([Type.Literal("manual"), Type.Literal("ask"), Type.Literal("auto")])),
    models: Type.Optional(Type.Boolean()),
    query: Type.Optional(Type.String({ maxLength: 256 })),
    title: Type.Optional(Type.String({ maxLength: 200 })),
    content: Type.Optional(Type.String({ maxLength: 16000 })),
    confirmed: Type.Optional(Type.Literal(true)),
  },
  { additionalProperties: false },
);
export type ProviderCommand = Static<typeof ProviderCommandSchema>;
export type ProviderSummary = {
  id: string;
  name: string;
  endpoint: string;
  grants: ProviderGrant[];
  mode: NonNullable<ProviderCommand["mode"]>;
  models: boolean;
  modelCount: number;
  online?: boolean;
  query?: string;
};
export const SharedModels = Type.Array(
  Type.Object(
    {
      provider: Type.String({ pattern: "^[A-Za-z0-9_.-]{1,64}$" }),
      id: Type.String({ pattern: "^[A-Za-z0-9_./:@+-]{1,190}$" }),
      api: Type.Union([
        Type.Literal("openai-completions"),
        Type.Literal("openai-responses"),
        Type.Literal("anthropic-messages"),
      ]),
      image: Type.Boolean(),
    },
    { additionalProperties: false },
  ),
  { maxItems: 2048 },
);
export type SharedModel = Static<typeof SharedModels>[number];

export function providerInvitation(uri: string) {
  if (uri.length > 1200) throw Error("invitation");
  const link = new URL(uri),
    q = link.searchParams;
  const endpoint = q.get("endpoint") ?? "",
    pin = q.get("pin") ?? "",
    id = q.get("id") ?? "",
    secret = q.get("secret") ?? "";
  const url = new URL(endpoint);
  const grants = q.get("grants")?.split(",");
  if (
    link.protocol !== "plc-pair:" ||
    link.host !== "provider" ||
    link.username ||
    link.password ||
    link.pathname ||
    link.hash ||
    [...q.keys()].sort().join(",") !== "endpoint,grants,id,pin,secret,v" ||
    q.get("v") !== "1" ||
    url.protocol !== "https:" ||
    Number(url.port) < 1024 ||
    url.origin !== endpoint ||
    url.hostname === "0.0.0.0" ||
    !/^[a-z0-9][a-z0-9.-]{0,252}$/.test(url.hostname) ||
    !/^[a-f0-9]{64}$/.test(pin) ||
    !/^[a-f0-9]{32}$/.test(id) ||
    !/^[a-f0-9]{64}$/.test(secret) ||
    !Value.Check(ProviderGrants, grants)
  )
    throw Error("invitation");
  return { endpoint, pin, id, secret, grants };
}
