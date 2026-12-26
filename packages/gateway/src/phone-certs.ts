import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  verify,
  X509Certificate,
} from "node:crypto";
import { isIPv4 } from "node:net";
import forge from "node-forge";

const { pki } = forge;
const day = 86_400_000;
export const hash = (input: string | Buffer) => createHash("sha256").update(input).digest("hex");
export type Authority = { ca: string; key: string; endpoint: string; listen: string; enabled: boolean };
function keys() {
  return generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { format: "pem", type: "spki" },
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
  });
}

function issue(name: string, pem: string, issuer?: Authority, host?: string) {
  const cert = pki.createCertificate();
  cert.serialNumber = "01" + randomBytes(18).toString("hex");
  cert.publicKey = pki.publicKeyFromPem(pem);
  cert.validity.notBefore = new Date(Date.now() - 300_000);
  cert.validity.notAfter = new Date(Date.now() + day * (!issuer ? 3650 : host ? 365 : 90));
  cert.setSubject([{ name: "commonName", value: name }]);
  cert.setIssuer(issuer ? pki.certificateFromPem(issuer.ca).subject.attributes : cert.subject.attributes);
  cert.setExtensions([
    { name: "basicConstraints", critical: true, cA: !issuer, ...(!issuer ? { pathLenConstraint: 0 } : {}) },
    { name: "keyUsage", critical: true, digitalSignature: true, keyCertSign: !issuer, cRLSign: !issuer },
    ...(issuer ? [{ name: "extKeyUsage", serverAuth: !!host, clientAuth: !host }] : []),
    ...(host
      ? [{ name: "subjectAltName", altNames: [isIPv4(host) ? { type: 7, ip: host } : { type: 2, value: host }] }]
      : []),
  ]);
  return cert;
}
function sign(cert: forge.pki.Certificate, key: string) {
  cert.sign(pki.privateKeyFromPem(key), forge.md.sha256.create());
  return pki.certificateToPem(cert);
}
export function newAuthority(endpoint: string, listen: string): Authority {
  const pair = keys();
  return {
    endpoint,
    listen,
    enabled: true,
    key: pair.privateKey,
    ca: sign(issue("PLC Device CA", pair.publicKey), pair.privateKey),
  };
}
export function serverIdentity(authority: Authority) {
  const pair = keys();
  return {
    ca: authority.ca,
    key: pair.privateKey,
    cert:
      sign(issue("PLC Gateway", pair.publicKey, authority, new URL(authority.endpoint).hostname), authority.key) +
      authority.ca,
  };
}
export function verifyDevice(id: string, secret: string, pub: string, proof: string) {
  if (pub.length > 1024 || proof.length > 1024 || !/^[A-Za-z0-9+/]+=*$/.test(pub)) return false;
  try {
    const key = createPublicKey({ key: Buffer.from(pub, "base64"), format: "der", type: "spki" });
    return (
      key.asymmetricKeyType === "rsa" &&
      key.asymmetricKeyDetails?.modulusLength === 2048 &&
      key.asymmetricKeyDetails.publicExponent === 65537n &&
      key.export({ format: "der", type: "spki" }).toString("base64") === pub &&
      verify(
        "sha256",
        Buffer.from(["plc-device-v1", id, secret, pub].join("\n")),
        key,
        Buffer.from(proof, "base64"),
      )
    );
  } catch {
    return false;
  }
}
export function deviceCert(authority: Authority, pub: string) {
  const pem = createPublicKey({ key: Buffer.from(pub, "base64"), format: "der", type: "spki" }).export({
    format: "pem",
    type: "spki",
  });
  return sign(issue("PLC Phone", pem.toString(), authority), authority.key);
}
export function pin(authority: Authority) {
  return hash(new X509Certificate(authority.ca).raw);
}
