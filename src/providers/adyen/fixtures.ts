import { randomBytes } from "node:crypto";
import { type AdyenNotificationItem, computeAdyenHmac } from "./index.ts";

/**
 * Generates an ephemeral synthetic hex HMAC key for local fixtures and tests.
 * Never represents a real Adyen account credential.
 */
export function generateSyntheticAdyenKey(): string {
  return randomBytes(32).toString("hex").toUpperCase();
}

export function buildSignedAdyenItem(
  overrides: Partial<AdyenNotificationItem>,
  hmacKeyHex: string,
): AdyenNotificationItem {
  const base: AdyenNotificationItem = {
    pspReference: "8812345678901234",
    originalReference: "",
    merchantAccountCode: "DemoMerchantFixture",
    merchantReference: "ORDER-FIXTURE-001",
    eventCode: "AUTHORISATION",
    eventDate: "2026-12-26T12:00:00Z",
    success: "true",
    amount: {
      currency: "BRL",
      value: 1000,
    },
    ...overrides,
  };
  const signature = computeAdyenHmac(base, hmacKeyHex);
  return {
    ...base,
    additionalData: {
      ...base.additionalData,
      hmacSignature: signature,
    },
  };
}

export function buildSignedAdyenBody(
  items: AdyenNotificationItem[],
): Uint8Array {
  const payload = {
    live: "false",
    notificationItems: items.map((item) => ({ NotificationRequestItem: item })),
  };
  return Buffer.from(JSON.stringify(payload), "utf8");
}
