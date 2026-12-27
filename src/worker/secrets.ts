import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from "node:crypto";
import { Binary } from "mongodb";
import type { Config } from "../config.ts";

type Keyring = Pick<Config, "encryptionKeys" | "encryptionActiveKey">;
export type Secret = {
  id: string;
  keyVersion: string;
  createdAt: Date;
  expiresAt: Date | null;
  iv: Binary;
  ciphertext: Binary;
  tag: Binary;
};
export type Endpoint = {
  _id: string;
  tenantId: string;
  url: string;
  status: "active" | "paused" | "disabled";
  secrets: Secret[];
  version: number;
};

function key(keys: Keyring, version: string) {
  if (!Object.hasOwn(keys.encryptionKeys, version))
    throw new Error("Encryption key version unavailable");
  return keys.encryptionKeys[version];
}

export function encryptSecret(
  keys: Keyring,
  tenant: string,
  endpoint: string,
  id: string,
  raw: Buffer,
  createdAt = new Date(),
): Secret {
  if (raw.length < 32 || raw.length > 128)
    throw new Error("Invalid signing key length");
  const iv = randomBytes(12);
  const cipher = createCipheriv(
    "aes-256-gcm",
    key(keys, keys.encryptionActiveKey),
    iv,
    { authTagLength: 16 },
  );
  cipher.setAAD(Buffer.from([tenant, endpoint, id].join(":")));
  const ciphertext = Buffer.concat([cipher.update(raw), cipher.final()]);
  return {
    id,
    createdAt,
    expiresAt: null,
    keyVersion: keys.encryptionActiveKey,
    iv: new Binary(iv),
    ciphertext: new Binary(ciphertext),
    tag: new Binary(cipher.getAuthTag()),
  };
}

export function decryptSecret(
  keys: Keyring,
  tenant: string,
  endpoint: string,
  secret: Secret,
) {
  if (secret.tag.value().byteLength !== 16)
    throw new Error("Invalid authentication tag length");
  const cipher = createDecipheriv(
    "aes-256-gcm",
    key(keys, secret.keyVersion),
    secret.iv.value(),
    { authTagLength: 16 },
  );
  cipher.setAAD(Buffer.from([tenant, endpoint, secret.id].join(":")));
  cipher.setAuthTag(secret.tag.value());
  return Buffer.concat([
    cipher.update(secret.ciphertext.value()),
    cipher.final(),
  ]);
}

export function signedHeaders(
  keys: Keyring,
  endpoint: Endpoint,
  id: string,
  body: string,
  now: Date,
) {
  const timestamp = String(Math.floor(now.valueOf() / 1000));
  const signatures = endpoint.secrets
    .filter((s) => !s.expiresAt || s.expiresAt > now)
    .map((s) => {
      const raw = decryptSecret(keys, endpoint.tenantId, endpoint._id, s);
      try {
        return (
          "v1," +
          createHmac("sha256", raw)
            .update([id, timestamp, body].join("."))
            .digest("base64")
        );
      } finally {
        raw.fill(0);
      }
    });
  if (!signatures.length) throw new Error("No active signing key");
  return {
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": signatures.join(" "),
  };
}
