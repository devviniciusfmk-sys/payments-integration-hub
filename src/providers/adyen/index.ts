import { createHmac, timingSafeEqual } from "node:crypto";
import { eventTypeRank } from "../../domain/catalog.ts";
import {
  isValidCurrencyCode,
  parseIntegerAmountToMinor,
} from "../../domain/money.ts";
import {
  assertNotTooFarInFuture,
  assertValidText255,
  type GatewayNotification,
  type NormalizedEvent,
  type PaymentGateway,
  parseStrictIsoTimestamp,
  unsupportedNotification,
} from "../../gateways/gateway.ts";

export type AdyenNotificationItem = {
  pspReference: string;
  originalReference?: string;
  merchantAccountCode: string;
  merchantReference: string;
  eventCode: string;
  eventDate: string;
  success: string | boolean;
  amount?: {
    value?: number | string | null;
    currency?: string | null;
  };
  additionalData?: Record<string, string | undefined>;
};

type AdyenEnvelope = {
  live?: string | boolean;
  notificationItems?: Array<{
    NotificationRequestItem?: AdyenNotificationItem;
  }>;
};

const hexKeyPattern = /^(?:[0-9a-fA-F]{2})+$/;

function decodeHexKey(hexKey: string): Buffer {
  if (!hexKeyPattern.test(hexKey)) {
    throw new Error(
      "Invalid Adyen HMAC key: expected non-empty even-length hex string",
    );
  }
  return Buffer.from(hexKey, "hex");
}

function asStringField(value: unknown): string {
  if (value === undefined || value === null) {
    return "";
  }
  return String(value);
}

/**
 * Matches Adyen's official Node library (src/utils/hmacValidator.ts) for
 * standard NotificationRequestItem webhooks: 8 colon-separated fields with
 * no backslash/colon escaping.
 */
export function adyenSigningString(item: AdyenNotificationItem): string {
  return [
    asStringField(item.pspReference),
    asStringField(item.originalReference),
    asStringField(item.merchantAccountCode),
    asStringField(item.merchantReference),
    asStringField(item.amount?.value),
    asStringField(item.amount?.currency),
    asStringField(item.eventCode),
    asStringField(item.success),
  ].join(":");
}

export function computeAdyenHmac(
  item: AdyenNotificationItem,
  hmacKeyHex: string,
): string {
  const key = decodeHexKey(hmacKeyHex);
  const payload = adyenSigningString(item);
  return createHmac("sha256", key).update(payload, "utf8").digest("base64");
}

function constantTimeBase64Equal(expected: string, received: string): boolean {
  const expectedBuf = Buffer.from(expected, "utf8");
  const receivedBuf = Buffer.from(received, "utf8");
  return (
    expectedBuf.length === receivedBuf.length &&
    timingSafeEqual(expectedBuf, receivedBuf)
  );
}

export function parseAdyenEnvelope(body: Uint8Array): AdyenNotificationItem[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body).toString("utf8"));
  } catch {
    throw new Error("Invalid Adyen JSON payload");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid Adyen envelope");
  }
  const envelope = parsed as AdyenEnvelope;
  if (
    !Array.isArray(envelope.notificationItems) ||
    envelope.notificationItems.length === 0
  ) {
    throw new Error("Missing notificationItems");
  }
  const items: AdyenNotificationItem[] = [];
  for (const wrapper of envelope.notificationItems) {
    const item = wrapper?.NotificationRequestItem;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("Invalid NotificationRequestItem");
    }
    if (
      typeof item.pspReference !== "string" ||
      item.pspReference.length === 0 ||
      typeof item.eventCode !== "string" ||
      item.eventCode.length === 0 ||
      typeof item.eventDate !== "string" ||
      item.eventDate.length === 0
    ) {
      throw new Error("Missing required Adyen notification fields");
    }
    items.push(item);
  }
  return items;
}

export type AdyenVerifyResult =
  { ok: true; items: AdyenNotificationItem[] } | { ok: false; reason: string };

/**
 * Verifies every NotificationRequestItem in the batch.
 * If even one item fails verification, the whole batch is rejected (401).
 */
export function verifyAdyenNotification(
  body: Uint8Array,
  hmacKeyHex: string,
): AdyenVerifyResult {
  let key: Buffer;
  try {
    key = decodeHexKey(hmacKeyHex);
  } catch {
    return { ok: false, reason: "invalid_key" };
  }
  let items: AdyenNotificationItem[];
  try {
    items = parseAdyenEnvelope(body);
  } catch {
    return { ok: false, reason: "invalid_payload" };
  }
  for (const item of items) {
    const received = item.additionalData?.hmacSignature;
    if (typeof received !== "string" || received.length === 0) {
      return { ok: false, reason: "missing_signature" };
    }
    const expected = createHmac("sha256", key)
      .update(adyenSigningString(item), "utf8")
      .digest("base64");
    if (!constantTimeBase64Equal(expected, received)) {
      return { ok: false, reason: "invalid_signature" };
    }
  }
  return { ok: true, items };
}

function normalizeSuccess(value: string | boolean): "true" | "false" {
  if (value === true || value === "true") {
    return "true";
  }
  if (value === false || value === "false") {
    return "false";
  }
  throw new Error("Invalid Adyen success flag");
}

function parseOccurredAt(raw: string): Date {
  return parseStrictIsoTimestamp(raw, "Adyen eventDate");
}

function parseAmount(item: AdyenNotificationItem): {
  amountMinor: bigint | null;
  currency: string | null;
} {
  const rawValue = item.amount?.value;
  const rawCurrency = item.amount?.currency;
  const amountMinor =
    rawValue === undefined || rawValue === null || rawValue === ""
      ? null
      : parseIntegerAmountToMinor(rawValue);
  const currency =
    rawCurrency === undefined || rawCurrency === null || rawCurrency === ""
      ? null
      : rawCurrency;
  if (amountMinor !== null && currency === null) {
    throw new Error("Missing Adyen currency for non-null amount");
  }
  if (currency !== null && !isValidCurrencyCode(currency)) {
    throw new Error("Invalid Adyen currency code");
  }
  return { amountMinor, currency };
}

export function normalizeAdyenItem(
  item: AdyenNotificationItem,
  receivedAt: Date = new Date(),
): NormalizedEvent {
  const success = normalizeSuccess(item.success);
  const externalId = assertValidText255(
    `${item.pspReference}:${item.eventCode}:${success}`,
    "externalId",
  );
  const occurredAt = parseOccurredAt(item.eventDate);
  assertNotTooFarInFuture(occurredAt, receivedAt);
  const paymentRef = assertValidText255(
    item.originalReference && item.originalReference.length > 0
      ? item.originalReference
      : item.pspReference,
    "paymentRef",
  );
  assertValidText255(item.pspReference, "pspReference");
  const providerType = item.eventCode;

  if (providerType === "AUTHORISATION") {
    const amount = parseAmount(item);
    const type = success === "true" ? "payment.authorized" : "payment.failed";
    return {
      provider: "adyen",
      externalId,
      type,
      providerType,
      typeRank: eventTypeRank[type],
      occurredAt,
      paymentRef,
      data: amount,
    };
  }

  if (providerType === "CANCELLATION" && success === "true") {
    return {
      provider: "adyen",
      externalId,
      type: "payment.voided",
      providerType,
      typeRank: eventTypeRank["payment.voided"],
      occurredAt,
      paymentRef,
      data: parseAmount(item),
    };
  }

  if (providerType === "CAPTURE") {
    const type =
      success === "true" ? "payment.captured" : "payment.capture_failed";
    return {
      provider: "adyen",
      externalId,
      type,
      providerType,
      typeRank: eventTypeRank[type],
      occurredAt,
      paymentRef,
      data: {
        ...parseAmount(item),
        captureRef: item.pspReference,
      },
    };
  }

  if (providerType === "CAPTURE_FAILED") {
    return {
      provider: "adyen",
      externalId,
      type: "payment.capture_failed",
      providerType,
      typeRank: eventTypeRank["payment.capture_failed"],
      occurredAt,
      paymentRef,
      data: {
        ...parseAmount(item),
        captureRef: item.pspReference,
      },
    };
  }

  if (providerType === "REFUND") {
    const type =
      success === "true" ? "payment.refunded" : "payment.refund_failed";
    return {
      provider: "adyen",
      externalId,
      type,
      providerType,
      typeRank: eventTypeRank[type],
      occurredAt,
      paymentRef,
      data: {
        ...parseAmount(item),
        refundRef: item.pspReference,
      },
    };
  }

  if (providerType === "REFUND_FAILED") {
    return {
      provider: "adyen",
      externalId,
      type: "payment.refund_failed",
      providerType,
      typeRank: eventTypeRank["payment.refund_failed"],
      occurredAt,
      paymentRef,
      data: {
        ...parseAmount(item),
        refundRef: item.pspReference,
      },
    };
  }

  if (providerType === "REFUNDED_REVERSED") {
    return {
      provider: "adyen",
      externalId,
      type: "payment.refund_reversed",
      providerType,
      typeRank: eventTypeRank["payment.refund_reversed"],
      occurredAt,
      paymentRef,
      data: {
        ...parseAmount(item),
        refundRef: item.pspReference,
      },
    };
  }

  if (providerType === "NOTIFICATION_OF_CHARGEBACK") {
    return {
      provider: "adyen",
      externalId,
      type: "dispute.opened",
      providerType,
      typeRank: eventTypeRank["dispute.opened"],
      occurredAt,
      paymentRef,
      data: {
        ...parseAmount(item),
        disputeRef: item.pspReference,
      },
    };
  }

  if (providerType === "CHARGEBACK") {
    return {
      provider: "adyen",
      externalId,
      type: "dispute.chargeback",
      providerType,
      typeRank: eventTypeRank["dispute.chargeback"],
      occurredAt,
      paymentRef,
      data: {
        ...parseAmount(item),
        disputeRef: item.pspReference,
      },
    };
  }

  if (providerType === "CHARGEBACK_REVERSED") {
    return {
      provider: "adyen",
      externalId,
      type: "dispute.chargeback_reversed",
      providerType,
      typeRank: eventTypeRank["dispute.chargeback_reversed"],
      occurredAt,
      paymentRef,
      data: {
        ...parseAmount(item),
        disputeRef: item.pspReference,
      },
    };
  }

  return unsupportedNotification({
    provider: "adyen",
    externalId,
    providerType,
    occurredAt,
    paymentRef,
  });
}

export const ADYEN_ACKNOWLEDGMENT = "[accepted]" as const;

export class AdyenGateway implements PaymentGateway {
  readonly provider = "adyen" as const;
  readonly acknowledgment = ADYEN_ACKNOWLEDGMENT;

  verify(body: Uint8Array, hmacKeyHex: string): AdyenVerifyResult {
    return verifyAdyenNotification(body, hmacKeyHex);
  }

  normalize(input: GatewayNotification): NormalizedEvent[] {
    const items = parseAdyenEnvelope(input.body);
    return items.map((item) => normalizeAdyenItem(item, input.receivedAt));
  }
}
