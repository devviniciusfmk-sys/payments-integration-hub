export const providers = ["stripe", "adyen", "paypal"] as const;
export type Provider = (typeof providers)[number];

export const eventTypes = [
  "payment.authorized",
  "payment.failed",
  "payment.voided",
  "payment.capture_pending",
  "payment.captured",
  "payment.capture_failed",
  "payment.refund_pending",
  "payment.refunded",
  "payment.refund_failed",
  "payment.refund_reversed",
  "dispute.opened",
  "dispute.chargeback",
  "dispute.chargeback_reversed",
  "dispute.resolved",
  "provider.unsupported",
] as const;
export type EventType = (typeof eventTypes)[number];

export const eventTypeRank = {
  "payment.authorized": 10,
  "payment.failed": 11,
  "payment.voided": 12,
  "payment.capture_pending": 20,
  "payment.captured": 21,
  "payment.capture_failed": 22,
  "payment.refund_pending": 30,
  "payment.refunded": 31,
  "payment.refund_failed": 32,
  "payment.refund_reversed": 33,
  "dispute.opened": 40,
  "dispute.chargeback": 41,
  "dispute.chargeback_reversed": 42,
  "dispute.resolved": 43,
  "provider.unsupported": 90,
} as const satisfies Record<EventType, number>;

export const graphqlEventName = {
  "payment.authorized": "PAYMENT_AUTHORIZED",
  "payment.failed": "PAYMENT_FAILED",
  "payment.voided": "PAYMENT_VOIDED",
  "payment.capture_pending": "PAYMENT_CAPTURE_PENDING",
  "payment.captured": "PAYMENT_CAPTURED",
  "payment.capture_failed": "PAYMENT_CAPTURE_FAILED",
  "payment.refund_pending": "PAYMENT_REFUND_PENDING",
  "payment.refunded": "PAYMENT_REFUNDED",
  "payment.refund_failed": "PAYMENT_REFUND_FAILED",
  "payment.refund_reversed": "PAYMENT_REFUND_REVERSED",
  "dispute.opened": "DISPUTE_OPENED",
  "dispute.chargeback": "DISPUTE_CHARGEBACK",
  "dispute.chargeback_reversed": "DISPUTE_CHARGEBACK_REVERSED",
  "dispute.resolved": "DISPUTE_RESOLVED",
  "provider.unsupported": "PROVIDER_UNSUPPORTED",
} as const satisfies Record<EventType, string>;

export const endpointEventTypes = eventTypes.filter(
  (type) => type !== "provider.unsupported",
);

export const paymentStates = [
  "pending",
  "authorized",
  "failed",
  "voided",
  "captured",
  "partially_refunded",
  "refunded",
  "disputed",
  "charged_back",
] as const;
export type PaymentState = (typeof paymentStates)[number];

export const anomalyReasons = [
  "currency_mismatch",
  "amount_conflict",
  "missing_amount",
  "over_refund",
  "over_chargeback",
  "void_after_capture",
  "failure_after_success",
  "dispute_without_capture",
  "too_many_events",
] as const;
export type AnomalyReason = (typeof anomalyReasons)[number];

export function endpointCanDeliver(type: EventType): boolean {
  return type !== "provider.unsupported";
}
