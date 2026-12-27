import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { type EventType, eventTypeRank } from "../../domain/catalog.ts";
import type {
  GatewayNotification,
  NormalizedEvent,
} from "../../gateways/gateway.ts";
import {
  type IngressAdapter,
  IngressError,
  type SignedNotification,
} from "../../ingress/adapter.ts";

import { isSupportedCurrency } from "../../ingress/normalized-event.ts";

function verify(input: SignedNotification) {
  const header = input.headers["stripe-signature"];
  const fields =
    typeof header === "string"
      ? header.split(",").map((part) => part.trim())
      : [];
  const times = fields.filter((field) => field.startsWith("t="));
  if (times.length !== 1 || !/^t=[0-9]{1,12}$/.test(times[0]))
    throw new IngressError(401, "invalid_signature");
  const timestamp = times[0].slice(2);
  const expected = createHmac("sha256", input.secret)
    .update(`${timestamp}.`)
    .update(input.body)
    .digest();
  const matches = fields.some(
    (field) =>
      /^v1=[a-fA-F0-9]{64}$/.test(field) &&
      timingSafeEqual(expected, Buffer.from(field.slice(3), "hex")),
  );
  if (!matches) throw new IngressError(401, "invalid_signature");
  if (
    Math.abs(
      Math.floor(input.receivedAt.getTime() / 1000) - Number(timestamp),
    ) > input.toleranceSec
  )
    throw new IngressError(401, "timestamp_out_of_tolerance");
}

const reference = z
  .string()
  .min(1)
  .max(255)
  .refine((s) =>
    Array.from(s).every(
      (c) => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127,
    ),
  );
const envelope = z.object({
  id: z
    .string()
    .max(255)
    .regex(/^evt_[A-Za-z0-9]{8,}$/),
  type: reference.max(100),
  created: z.number().int().nonnegative(),
  data: z.object({ object: z.record(z.string(), z.unknown()) }),
});
function parseBody(body: Uint8Array): unknown {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body));
  } catch {
    throw new IngressError(400, "invalid_json");
  }
  function withinDepth(node: unknown, depth: number): boolean {
    return (
      node === null ||
      typeof node !== "object" ||
      (depth <= 32 &&
        Object.values(node).every((child) => withinDepth(child, depth + 1)))
    );
  }
  if (!withinDepth(value, 1)) throw new IngressError(400, "invalid_json");
  return value;
}
function ref(value: unknown): string {
  const result = reference.safeParse(value);
  if (!result.success) throw new IngressError(422, "invalid_event");
  return result.data;
}
const types = new Map<string, EventType>([
  ["payment_intent.amount_capturable_updated", "payment.authorized"],
  ["payment_intent.payment_failed", "payment.failed"],
  ["payment_intent.canceled", "payment.voided"],
  ["charge.captured", "payment.captured"],
  ["refund.failed", "payment.refund_failed"],
  ["charge.dispute.created", "dispute.opened"],
  ["charge.dispute.closed", "dispute.resolved"],
  ["charge.dispute.funds_withdrawn", "dispute.chargeback"],
  ["charge.dispute.funds_reinstated", "dispute.chargeback_reversed"],
]);
function normalize(input: GatewayNotification): NormalizedEvent[] {
  const parsed = envelope.safeParse(parseBody(input.body));
  if (!parsed.success) throw new IngressError(422, "invalid_event");
  const {
    id: externalId,
    type: providerType,
    created,
    data: { object },
  } = parsed.data;
  const occurredAt = new Date(created * 1000);
  if (
    !Number.isFinite(occurredAt.getTime()) ||
    occurredAt.getTime() > input.receivedAt.getTime() + 300000
  )
    throw new IngressError(422, "invalid_event");
  let type = types.get(providerType) ?? "provider.unsupported";
  if (providerType === "refund.updated" && object.status === "succeeded")
    type = "payment.refunded";
  if (providerType === "refund.created" && object.status === "pending")
    type = "payment.refund_pending";
  const base = {
    provider: "stripe" as const,
    externalId,
    providerType,
    type,
    typeRank: eventTypeRank[type],
    occurredAt,
  };
  if (type === "provider.unsupported")
    return [
      {
        ...base,
        paymentRef:
          reference.safeParse(object.payment_intent).data ??
          reference.safeParse(object.id).data ??
          externalId,
        data: null,
      },
    ];
  const paymentRef = ref(
    providerType.startsWith("payment_intent.")
      ? object.id
      : object.payment_intent,
  );
  const rawAmount =
    type === "payment.captured"
      ? object.amount_captured
      : type === "payment.authorized"
        ? object.amount_capturable
        : object.amount;
  if (
    typeof rawAmount !== "number" ||
    !Number.isSafeInteger(rawAmount) ||
    rawAmount < 0 ||
    rawAmount > 1e12
  )
    throw new IngressError(422, "invalid_amount");
  if (
    typeof object.currency !== "string" ||
    !/^[a-z]{3}$|^[A-Z]{3}$/.test(object.currency) ||
    !isSupportedCurrency(object.currency.toUpperCase())
  )
    throw new IngressError(422, "invalid_currency");
  const refs =
    type === "payment.captured"
      ? { captureRef: ref(object.id) }
      : type.startsWith("payment.refund")
        ? { refundRef: ref(object.id) }
        : type.startsWith("dispute.")
          ? { disputeRef: ref(object.id) }
          : {};
  return [
    {
      ...base,
      paymentRef,
      data: {
        ...refs,
        amountMinor: BigInt(rawAmount),
        currency: object.currency.toUpperCase(),
      },
    },
  ];
}
export const stripe: IngressAdapter = { provider: "stripe", verify, normalize };
