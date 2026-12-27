import { Binary, Long, ObjectId } from "mongodb";
import { eventTypeRank } from "../../src/domain/catalog.ts";

export const endpointA = "end_aaaaaaaaaaaaaaaa";
export const endpointB = "end_bbbbbbbbbbbbbbbb";

export function eventRow(receivedAt: Date, tenantId = "tenant-a") {
  const _id = new ObjectId();
  return {
    _id,
    tenantId,
    receivedAt,
    occurredAt: receivedAt,
    connectionId: "con_aaaaaaaaaaaaaaaa",
    provider: "stripe",
    externalId: _id.toHexString(),
    type: "payment.authorized",
    providerType: "payment_intent.amount_capturable_updated",
    typeRank: eventTypeRank["payment.authorized"],
    paymentRef: `pay_${_id}`,
    data: { amountMinor: Long.fromInt(100), currency: "BRL" },
    rawPayloadId: new ObjectId(),
  };
}

export function deliveryRow(
  event: ReturnType<typeof eventRow>,
  status = "SUCCEEDED",
  updatedAt = event.receivedAt,
  endpointId = endpointA,
) {
  return {
    _id: new ObjectId(),
    eventId: event._id,
    tenantId: event.tenantId,
    endpointId,
    status,
    updatedAt,
    createdAt: event.receivedAt,
    attemptCount: 0,
    nextAttemptAt: event.receivedAt,
    lockedBy: null,
    lockedUntil: null,
    leaseToken: 0,
    kind: "original",
    replayOf: null,
    lastError: null,
  };
}

export function attemptRow(
  delivery: ReturnType<typeof deliveryRow>,
  attemptNo: number,
  startedAt: Date,
  outcome = "success",
) {
  return {
    _id: new ObjectId(),
    deliveryId: delivery._id,
    tenantId: delivery.tenantId,
    endpointId: delivery.endpointId,
    attemptNo,
    startedAt,
    outcome,
    finishedAt: new Date(startedAt.getTime() + attemptNo),
    durationMs: attemptNo,
    httpStatus: outcome === "success" ? 200 : null,
    responseSnippet: "",
  };
}

export function endpointRow(_id: string, tenantId: string, now: Date) {
  return {
    _id,
    tenantId,
    url: "https://erp.example.test/hooks",
    status: "active",
    disabledReason: null,
    eventTypes: ["payment.authorized"],
    version: 1,
    createdAt: now,
    updatedAt: now,
    secrets: [
      {
        id: "synthetic-key-reference",
        keyVersion: "v1",
        iv: new Binary(Buffer.alloc(12)),
        tag: new Binary(Buffer.alloc(16)),
        ciphertext: new Binary(Buffer.alloc(32)),
        createdAt: now,
        expiresAt: null,
      },
    ],
  };
}
