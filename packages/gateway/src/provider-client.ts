import { generateKeyPairSync, sign, X509Certificate } from "node:crypto";
import { connect } from "node:tls";
import { request } from "node:https";
import { isIP } from "node:net";
import { once } from "node:events";
import { providerInvitation } from "@pi-lead-child/protocol";
import { hash } from "./phone-certs.js";

type Host = { endpoint: string; ca: string };
export type Identity = Host & { key: string; cert: string; token: string };

// Bootstrap only the public trust anchor. No HTTP bytes, secrets or client
// credentials are sent until a second, fully CA/hostname verified connection.
async function pinnedCA(endpoint: string, pin: string) {
  const { hostname, port } = new URL(endpoint);
  const socket = connect({
    host: hostname,
    port: Number(port),
    servername: isIP(hostname) ? undefined : hostname,
    rejectUnauthorized: false,
  });
  const timeout = setTimeout(() => socket.destroy(Error("timeout")), 5000);
  try {
    await once(socket, "secureConnect");
    const issuer = socket.getPeerCertificate(true).issuerCertificate;
    if (!issuer || hash(issuer.raw) !== pin) throw Error("pin");
    const ca = new X509Certificate(issuer.raw);
    if (!ca.ca) throw Error("authority");
    return ca.toString();
  } finally {
    clearTimeout(timeout);
    socket.destroy();
  }
}

export function send(host: Host | Identity, path: string, body?: object, signal = AbortSignal.timeout(6000)) {
  return new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
    const auth = "token" in host ? host : undefined;
    const req = request(
      host.endpoint + path,
      {
        agent: false,
        ca: host.ca,
        cert: auth?.cert,
        key: auth?.key,
        signal,
        method: body ? "POST" : "GET",
        headers: {
          "content-type": "application/json",
          ...(auth ? { authorization: "Bearer " + auth.token } : {}),
        },
      },
      resolve,
    );
    req.on("error", reject);
    req.end(body ? JSON.stringify(body) : undefined);
  });
}

export async function rpc(host: Host | Identity, path: string, body?: object, signal?: AbortSignal) {
  const res = await send(host, path, body, signal);
  if (![200, 201, 202].includes(res.statusCode!)) {
    res.destroy();
    throw Error("request denied");
  }
  let text = "";
  for await (const chunk of res.setEncoding("utf8")) {
    text += chunk;
    if (text.length > 1024 * 1024) throw Error("response size");
  }
  return JSON.parse(text);
}

export async function beginPair(uri: string, name: string, allowed: string[], ownPin?: string) {
  const { endpoint, pin, id, secret, grants } = providerInvitation(uri);
  if (pin === ownPin || !name || JSON.stringify(grants) !== JSON.stringify(allowed)) throw Error("grant mismatch");
  const ca = await pinnedCA(endpoint, pin);
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pub = publicKey.export({ type: "spki", format: "der" }).toString("base64");
  const proof = sign("sha256", Buffer.from(["plc-device-v1", id, secret, pub].join("\n")), privateKey).toString(
    "base64",
  );
  const claim = { id, secret, pub, proof, grants };
  const host = { endpoint, ca };
  const { code } = await rpc(host, "/v1/mobile/enroll", claim);
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) throw Error("challenge");
  return {
    code,
    expires: Date.now() + 900000,
    async finish() {
      const { token, cert, binding } = await rpc(host, "/v1/mobile/enroll", claim);
      if (
        typeof cert !== "string" ||
        !/^[0-9a-f]{64}$/.test(token) ||
        JSON.stringify(binding?.scopes) !== JSON.stringify(grants) ||
        !new X509Certificate(cert).checkPrivateKey(privateKey)
      )
        throw Error("identity");
      const identity = {
        endpoint,
        ca,
        token,
        cert,
        key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      };
      return { identity, name, grants, id };
    },
  };
}
