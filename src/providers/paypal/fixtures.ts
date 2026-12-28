import { createSign, generateKeyPairSync } from "node:crypto";
import {
  buildPayPalSignedMessage,
  type PayPalWebhookEvent,
  type PayPalWebhookHeaders,
} from "./index.ts";

export const SYNTHETIC_PAYPAL_CERT_URL =
  "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-00000000-00000000-00000000";

export type SyntheticPayPalKeyPair = {
  privateKeyPem: string;
  publicKeyPem: string;
  certUrl: string;
  webhookId: string;
};

/**
 * Generates an ephemeral synthetic RSA-2048 key pair for offline PayPal
 * webhook signature tests. Never uses real PayPal certificates or APIs.
 */
export function generateSyntheticPayPalKeyPair(
  webhookId = "WH-FIXTURE-0001",
  certUrl = SYNTHETIC_PAYPAL_CERT_URL,
): SyntheticPayPalKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  return {
    privateKeyPem: privateKey,
    publicKeyPem: publicKey,
    certUrl,
    webhookId,
  };
}

export function signPayPalFixture(input: {
  event: PayPalWebhookEvent;
  keys: SyntheticPayPalKeyPair;
  transmissionId?: string;
  transmissionTime?: string;
  rawBodyOverride?: string;
}): { rawBody: Uint8Array; headers: PayPalWebhookHeaders } {
  const rawBody = Buffer.from(
    input.rawBodyOverride ?? JSON.stringify(input.event),
    "utf8",
  );
  const partialHeaders = {
    transmissionId: input.transmissionId ?? "tx-fixture-0001",
    transmissionTime: input.transmissionTime ?? "2026-12-26T12:00:00Z",
  };
  const message = buildPayPalSignedMessage(
    partialHeaders,
    input.keys.webhookId,
    rawBody,
  );
  const signer = createSign("SHA256");
  signer.update(message, "utf8");
  const transmissionSig = signer.sign(input.keys.privateKeyPem, "base64");
  return {
    rawBody,
    headers: {
      ...partialHeaders,
      certUrl: input.keys.certUrl,
      authAlgo: "SHA256withRSA",
      transmissionSig,
    },
  };
}
