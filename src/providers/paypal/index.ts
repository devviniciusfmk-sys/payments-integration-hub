import { createVerify } from "node:crypto";
import { crc32 } from "node:zlib";
import { eventTypeRank } from "../../domain/catalog.ts";
import {
  isValidCurrencyCode,
  parseDecimalAmountToMinor,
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

export type PayPalWebhookHeaders = {
  transmissionId: string;
  transmissionTime: string;
  certUrl: string;
  authAlgo: string;
  transmissionSig: string;
};

export type PayPalWebhookEvent = {
  id: string;
  create_time: string;
  event_type: string;
  resource?: {
    id?: string;
    dispute_id?: string;
    amount?: {
      currency_code?: string;
      value?: string;
    };
    supplementary_data?: {
      related_ids?: {
        order_id?: string;
        authorization_id?: string;
        capture_id?: string;
      };
    };
    disputed_transactions?: Array<{
      seller_transaction_id?: string;
    }>;
  };
};

export type CertificateResolver = (
  certUrl: string,
) => Promise<string | null> | string | null;

const allowedCertHosts = new Set(["api.paypal.com", "api.sandbox.paypal.com"]);
const certPathPrefix = "/v1/notifications/certs/";
const base64Pattern = /^[A-Za-z0-9+/]+={0,2}$/;
const payPalEventIdPattern = /^WH-[A-Z0-9-]{8,255}$/;

/**
 * Strict anti-SSRF validator for PayPal certificate URLs.
 * Official docs omit host allowlisting in their sample code; we enforce HTTPS,
 * exact PayPal API hosts, default port, no credentials, and exact cert path prefix.
 */
export function isAllowedPayPalCertUrl(rawUrl: string): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "https:") {
    return false;
  }
  if (url.username !== "" || url.password !== "") {
    return false;
  }
  if (url.port !== "" && url.port !== "443") {
    return false;
  }
  if (!allowedCertHosts.has(url.hostname)) {
    return false;
  }
  if (url.search !== "" || url.hash !== "") {
    return false;
  }
  if (
    rawUrl.includes("..") ||
    rawUrl.includes("%2e") ||
    rawUrl.includes("%2E")
  ) {
    return false;
  }
  if (!url.pathname.startsWith(certPathPrefix)) {
    return false;
  }
  const certId = url.pathname.slice(certPathPrefix.length);
  return /^CERT-[A-Za-z0-9-]+$/.test(certId);
}

export function extractPayPalHeaders(
  headers: Record<string, string | string[] | undefined>,
): PayPalWebhookHeaders | null {
  const read = (name: string): string | undefined => {
    const value = headers[name] ?? headers[name.toLowerCase()];
    if (typeof value === "string" && value.length > 0) {
      return value;
    }
    return undefined;
  };
  const transmissionId = read("paypal-transmission-id");
  const transmissionTime = read("paypal-transmission-time");
  const certUrl = read("paypal-cert-url");
  const authAlgo = read("paypal-auth-algo");
  const transmissionSig = read("paypal-transmission-sig");
  if (
    !transmissionId ||
    !transmissionTime ||
    !certUrl ||
    !authAlgo ||
    !transmissionSig
  ) {
    return null;
  }
  return {
    transmissionId,
    transmissionTime,
    certUrl,
    authAlgo,
    transmissionSig,
  };
}

/**
 * Unsigned 32-bit decimal CRC-32 computed strictly over raw request bytes.
 */
export function computeRawBodyCrc32(rawBody: Uint8Array): string {
  return (crc32(rawBody) >>> 0).toString(10);
}

export function buildPayPalSignedMessage(
  headers: Pick<PayPalWebhookHeaders, "transmissionId" | "transmissionTime">,
  webhookId: string,
  rawBody: Uint8Array,
): string {
  return [
    headers.transmissionId,
    headers.transmissionTime,
    webhookId,
    computeRawBodyCrc32(rawBody),
  ].join("|");
}

export type PayPalVerifyResult =
  { ok: true; message: string } | { ok: false; reason: string };

export async function verifyPayPalNotification(input: {
  rawBody: Uint8Array;
  headers: PayPalWebhookHeaders;
  webhookId: string;
  resolveCertificate: CertificateResolver;
}): Promise<PayPalVerifyResult> {
  if (!input.webhookId) {
    return { ok: false, reason: "missing_webhook_id" };
  }
  if (input.headers.authAlgo !== "SHA256withRSA") {
    return { ok: false, reason: "unsupported_auth_algo" };
  }
  if (!isAllowedPayPalCertUrl(input.headers.certUrl)) {
    return { ok: false, reason: "disallowed_cert_url" };
  }
  if (
    input.headers.transmissionSig.length % 4 !== 0 ||
    !base64Pattern.test(input.headers.transmissionSig)
  ) {
    return { ok: false, reason: "invalid_signature_encoding" };
  }
  const certPem = await input.resolveCertificate(input.headers.certUrl);
  if (!certPem) {
    return { ok: false, reason: "certificate_unavailable" };
  }
  const message = buildPayPalSignedMessage(
    input.headers,
    input.webhookId,
    input.rawBody,
  );
  const sigBytes = Buffer.from(input.headers.transmissionSig, "base64");
  const verifier = createVerify("SHA256");
  verifier.update(message, "utf8");
  const valid = verifier.verify(certPem, sigBytes);
  if (!valid) {
    return { ok: false, reason: "invalid_signature" };
  }
  return { ok: true, message };
}

export function isWithinTolerance(
  transmissionTime: string,
  now: Date,
  toleranceSec: number,
): boolean {
  const sent = new Date(transmissionTime);
  if (Number.isNaN(sent.getTime())) {
    return false;
  }
  return Math.abs(now.getTime() - sent.getTime()) <= toleranceSec * 1000;
}

export function parsePayPalEvent(body: Uint8Array): PayPalWebhookEvent {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(body).toString("utf8"));
  } catch {
    throw new Error("Invalid PayPal JSON payload");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid PayPal payload");
  }
  const event = parsed as PayPalWebhookEvent;
  if (
    typeof event.id !== "string" ||
    event.id.length === 0 ||
    event.id.length > 255 ||
    !payPalEventIdPattern.test(event.id) ||
    typeof event.event_type !== "string" ||
    event.event_type.length === 0 ||
    typeof event.create_time !== "string" ||
    event.create_time.length === 0
  ) {
    throw new Error("Missing or invalid PayPal webhook fields");
  }
  return event;
}

function parseOccurredAt(raw: string): Date {
  return parseStrictIsoTimestamp(raw, "PayPal create_time");
}

function parsePayPalAmount(event: PayPalWebhookEvent): {
  amountMinor: bigint | null;
  currency: string | null;
} {
  const amount = event.resource?.amount;
  if (!amount) {
    return { amountMinor: null, currency: null };
  }
  const rawCurrency = amount.currency_code ?? null;
  const rawValue = amount.value ?? null;
  if (rawCurrency === null && rawValue === null) {
    return { amountMinor: null, currency: null };
  }
  if (rawCurrency === null || !isValidCurrencyCode(rawCurrency)) {
    throw new Error("Invalid PayPal currency_code");
  }
  if (rawValue === null) {
    return { amountMinor: null, currency: rawCurrency };
  }
  return {
    amountMinor: parseDecimalAmountToMinor(rawValue, rawCurrency, "paypal"),
    currency: rawCurrency,
  };
}

function readOptionalStringAnchor(
  value: unknown,
  field: string,
): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Error(`Invalid PayPal ${field}: expected string`);
  }
  return value.length > 0 ? value : undefined;
}

function resolvePayPalPaymentRef(event: PayPalWebhookEvent): string {
  const related = event.resource?.supplementary_data?.related_ids;
  const orderId = readOptionalStringAnchor(related?.order_id, "order_id");
  if (orderId) {
    return orderId;
  }
  const authorizationId = readOptionalStringAnchor(
    related?.authorization_id,
    "authorization_id",
  );
  if (authorizationId) {
    return authorizationId;
  }
  const captureId = readOptionalStringAnchor(related?.capture_id, "capture_id");
  if (captureId) {
    return captureId;
  }
  if (event.event_type.startsWith("PAYMENT.CAPTURE.")) {
    const resourceId = readOptionalStringAnchor(
      event.resource?.id,
      "resource.id",
    );
    if (resourceId) {
      return resourceId;
    }
  }
  if (event.event_type.startsWith("CUSTOMER.DISPUTE.")) {
    const sellerTx = readOptionalStringAnchor(
      event.resource?.disputed_transactions?.[0]?.seller_transaction_id,
      "seller_transaction_id",
    );
    if (sellerTx) {
      return sellerTx;
    }
  }
  throw new Error("Missing PayPal paymentRef anchor in payload");
}

function requirePayPalResourceId(
  event: PayPalWebhookEvent,
  context: string,
): string {
  const id = event.resource?.id;
  if (typeof id !== "string" || id.length === 0) {
    throw new Error(`Missing PayPal resource.id for ${context}`);
  }
  return assertValidText255(id, `${context}Ref`);
}

function requirePayPalDisputeId(event: PayPalWebhookEvent): string {
  const id = event.resource?.dispute_id;
  if (typeof id !== "string" || id.length === 0) {
    throw new Error("Missing PayPal dispute_id for dispute");
  }
  return assertValidText255(id, "disputeRef");
}

export function normalizePayPalEvent(
  event: PayPalWebhookEvent,
  receivedAt: Date = new Date(),
): NormalizedEvent {
  if (event.id.length > 255 || !payPalEventIdPattern.test(event.id)) {
    throw new Error("Invalid PayPal event id format");
  }
  const externalId = assertValidText255(event.id, "externalId");
  const providerType = event.event_type;
  const occurredAt = parseOccurredAt(event.create_time);
  assertNotTooFarInFuture(occurredAt, receivedAt);
  const paymentRef = assertValidText255(
    resolvePayPalPaymentRef(event),
    "paymentRef",
  );

  switch (providerType) {
    case "PAYMENT.AUTHORIZATION.CREATED":
      return {
        provider: "paypal",
        externalId,
        type: "payment.authorized",
        providerType,
        typeRank: eventTypeRank["payment.authorized"],
        occurredAt,
        paymentRef,
        data: parsePayPalAmount(event),
      };
    case "PAYMENT.AUTHORIZATION.VOIDED":
      return {
        provider: "paypal",
        externalId,
        type: "payment.voided",
        providerType,
        typeRank: eventTypeRank["payment.voided"],
        occurredAt,
        paymentRef,
        data: parsePayPalAmount(event),
      };
    case "PAYMENT.CAPTURE.COMPLETED":
      return {
        provider: "paypal",
        externalId,
        type: "payment.captured",
        providerType,
        typeRank: eventTypeRank["payment.captured"],
        occurredAt,
        paymentRef,
        data: {
          ...parsePayPalAmount(event),
          captureRef: requirePayPalResourceId(event, "capture"),
        },
      };
    case "PAYMENT.CAPTURE.DENIED":
      return {
        provider: "paypal",
        externalId,
        type: "payment.capture_failed",
        providerType,
        typeRank: eventTypeRank["payment.capture_failed"],
        occurredAt,
        paymentRef,
        data: {
          ...parsePayPalAmount(event),
          captureRef: requirePayPalResourceId(event, "capture"),
        },
      };
    case "PAYMENT.CAPTURE.PENDING":
      return {
        provider: "paypal",
        externalId,
        type: "payment.capture_pending",
        providerType,
        typeRank: eventTypeRank["payment.capture_pending"],
        occurredAt,
        paymentRef,
        data: {
          ...parsePayPalAmount(event),
          captureRef: requirePayPalResourceId(event, "capture"),
        },
      };
    case "PAYMENT.CAPTURE.REFUNDED":
      return {
        provider: "paypal",
        externalId,
        type: "payment.refunded",
        providerType,
        typeRank: eventTypeRank["payment.refunded"],
        occurredAt,
        paymentRef,
        data: {
          ...parsePayPalAmount(event),
          refundRef: requirePayPalResourceId(event, "refund"),
        },
      };
    case "PAYMENT.CAPTURE.REVERSED":
      return {
        provider: "paypal",
        externalId,
        type: "dispute.chargeback",
        providerType,
        typeRank: eventTypeRank["dispute.chargeback"],
        occurredAt,
        paymentRef,
        data: {
          ...parsePayPalAmount(event),
          disputeRef: requirePayPalResourceId(event, "dispute"),
        },
      };
    case "CUSTOMER.DISPUTE.CREATED":
      return {
        provider: "paypal",
        externalId,
        type: "dispute.opened",
        providerType,
        typeRank: eventTypeRank["dispute.opened"],
        occurredAt,
        paymentRef,
        data: {
          ...parsePayPalAmount(event),
          disputeRef: requirePayPalDisputeId(event),
        },
      };
    case "CUSTOMER.DISPUTE.RESOLVED":
      return {
        provider: "paypal",
        externalId,
        type: "dispute.resolved",
        providerType,
        typeRank: eventTypeRank["dispute.resolved"],
        occurredAt,
        paymentRef,
        data: {
          ...parsePayPalAmount(event),
          disputeRef: requirePayPalDisputeId(event),
        },
      };
    default:
      return unsupportedNotification({
        provider: "paypal",
        externalId,
        providerType,
        occurredAt,
        paymentRef,
      });
  }
}

export class PayPalGateway implements PaymentGateway {
  readonly provider = "paypal" as const;

  verify(input: {
    rawBody: Uint8Array;
    headers: PayPalWebhookHeaders;
    webhookId: string;
    resolveCertificate: CertificateResolver;
  }): Promise<PayPalVerifyResult> {
    return verifyPayPalNotification(input);
  }

  normalize(input: GatewayNotification): NormalizedEvent[] {
    return [
      normalizePayPalEvent(parsePayPalEvent(input.body), input.receivedAt),
    ];
  }
}
