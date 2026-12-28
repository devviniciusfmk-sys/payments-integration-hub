import { randomInt } from "node:crypto";
import {
  Binary,
  type ClientSession,
  type Db,
  Int32,
  Long,
  type MongoClient,
  MongoError,
  ObjectId,
} from "mongodb";
import {
  type EventType,
  endpointCanDeliver,
  type Provider,
  providers,
} from "../domain/catalog.ts";
import { MAX_BSON_LONG } from "../domain/money.ts";
import {
  MAX_PROJECTED_EVENTS,
  type PaymentProjection,
  type ProjectableEvent,
  type ProjectedIdentity,
  projectPayment,
} from "../domain/project.ts";
import type { NormalizedEvent } from "../gateways/gateway.ts";

export type StoredEventDoc = {
  _id: ObjectId;
  tenantId: string;
  connectionId: string;
  provider: Provider;
  externalId: string;
  type: EventType;
  providerType: string;
  typeRank: number | Int32;
  occurredAt: Date;
  receivedAt: Date;
  paymentRef: string;
  data: {
    amountMinor: Long | number | bigint | null;
    currency: string | null;
    captureRef?: string;
    refundRef?: string;
    disputeRef?: string;
  } | null;
  rawPayloadId: ObjectId;
};

export type ApplyEventInput = {
  tenantId: string;
  connectionId: string;
  rawBody: Uint8Array;
  contentType: string;
  receivedAt: Date;
  events: NormalizedEvent[];
};

export type ApplyEventResult =
  | {
      status: "accepted";
      effect: "projected" | "none";
      eventIds: string[];
      deliveryCount: number;
      writeConflicts: number;
      paymentDuplicateRetries: number;
    }
  | {
      status: "duplicate";
      eventId: string | null;
      externalId: string;
      writeConflicts: number;
      paymentDuplicateRetries: number;
    }
  | {
      status: "retry_later";
      writeConflicts: number;
      paymentDuplicateRetries: number;
    };

export const MAX_PAYMENT_CREATE_RETRIES = 5;
export const MAX_TRANSIENT_TX_RETRIES = 25;

type MongoDuplicateKeyError = {
  code?: number;
  keyPattern?: Record<string, unknown>;
  keyValue?: Record<string, unknown>;
};

function hasKeys(
  record: Record<string, unknown> | undefined,
  keys: readonly string[],
): boolean {
  if (!record) {
    return false;
  }
  const present = Object.keys(record);
  if (present.length !== keys.length) {
    return false;
  }
  return keys.every((key) => Object.hasOwn(record, key));
}

function classifyDuplicateKey(
  error: unknown,
): "uniq_event" | "uniq_payment" | "uniq_delivery" | "other" | null {
  if (!error || typeof error !== "object") {
    return null;
  }
  const dup = error as MongoDuplicateKeyError;
  if (dup.code !== 11000) {
    return null;
  }
  const pattern = dup.keyPattern ?? dup.keyValue;
  if (hasKeys(pattern, ["tenantId", "connectionId", "externalId"])) {
    return "uniq_event";
  }
  if (hasKeys(pattern, ["tenantId", "provider", "paymentRef"])) {
    return "uniq_payment";
  }
  if (hasKeys(pattern, ["eventId", "endpointId"])) {
    return "uniq_delivery";
  }
  return "other";
}

function isTransientTxError(error: unknown): boolean {
  return (
    error instanceof MongoError &&
    error.hasErrorLabel("TransientTransactionError")
  );
}

function isUnknownCommitResult(error: unknown): boolean {
  return (
    error instanceof MongoError &&
    error.hasErrorLabel("UnknownTransactionCommitResult")
  );
}

function fromBsonLong(value: Long | number | bigint | null): bigint | null {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === "bigint") {
    return value;
  }
  if (typeof value === "number") {
    return BigInt(value);
  }
  return value.toBigInt();
}

function toBsonLong(value: bigint, field: string): Long {
  if (value < 0n || value > MAX_BSON_LONG) {
    throw new RangeError(
      `${field} (${value.toString()}) exceeds non-negative signed int64 BSON Long range`,
    );
  }
  return Long.fromBigInt(value);
}

function toProjectable(doc: StoredEventDoc): ProjectableEvent {
  return {
    tenantId: doc.tenantId,
    connectionId: doc.connectionId,
    provider: doc.provider,
    paymentRef: doc.paymentRef,
    externalId: doc.externalId,
    type: doc.type,
    providerType: doc.providerType,
    typeRank:
      typeof doc.typeRank === "number" ? doc.typeRank : doc.typeRank.valueOf(),
    occurredAt: doc.occurredAt,
    data:
      doc.data === null
        ? null
        : {
            amountMinor: fromBsonLong(doc.data.amountMinor),
            currency: doc.data.currency,
            ...(doc.data.captureRef !== undefined
              ? { captureRef: doc.data.captureRef }
              : {}),
            ...(doc.data.refundRef !== undefined
              ? { refundRef: doc.data.refundRef }
              : {}),
            ...(doc.data.disputeRef !== undefined
              ? { disputeRef: doc.data.disputeRef }
              : {}),
          },
  };
}

function serializeIdentities<S extends string>(
  items: ProjectedIdentity<S>[],
): Array<Record<string, unknown>> {
  return items.map((item) => ({
    ref: item.ref,
    status: item.status,
    amountMinor: toBsonLong(
      item.amountMinor,
      `identity(${item.ref}).amountMinor`,
    ),
    externalIds: item.externalIds,
    externalIdsOmitted: new Int32(item.externalIdsOmitted),
  }));
}

export function toPaymentDocumentFields(
  projection: PaymentProjection,
  now: Date,
): Record<string, unknown> {
  return {
    tenantId: projection.tenantId,
    provider: projection.provider,
    paymentRef: projection.paymentRef,
    state: projection.state,
    currency: projection.currency,
    currencyConflict: projection.currencyConflict,
    capturedMinor: toBsonLong(projection.capturedMinor, "capturedMinor"),
    refundAppliedMinor: toBsonLong(
      projection.refundAppliedMinor,
      "refundAppliedMinor",
    ),
    refundAwaitingCaptureMinor: toBsonLong(
      projection.refundAwaitingCaptureMinor,
      "refundAwaitingCaptureMinor",
    ),
    chargebackAppliedMinor: toBsonLong(
      projection.chargebackAppliedMinor,
      "chargebackAppliedMinor",
    ),
    netMinor: toBsonLong(projection.netMinor, "netMinor"),
    captures: serializeIdentities(projection.captures),
    refunds: serializeIdentities(projection.refunds),
    disputes: serializeIdentities(projection.disputes),
    capturesOmitted: new Int32(projection.capturesOmitted),
    refundsOmitted: new Int32(projection.refundsOmitted),
    disputesOmitted: new Int32(projection.disputesOmitted),
    anomalies: projection.anomalies.map((item) => ({
      reason: item.reason,
      externalId: item.externalId,
    })),
    anomaliesOmitted: new Int32(projection.anomaliesOmitted),
    eventCount: new Int32(projection.eventCount),
    projectedEventCount: new Int32(projection.projectedEventCount),
    projectionVersion: new Int32(projection.projectionVersion),
    lastEventAt: projection.lastEventAt,
    updatedAt: now,
  };
}

export const canonicalEventSort = {
  occurredAt: 1,
  typeRank: 1,
  providerType: 1,
  externalId: 1,
  connectionId: 1,
} as const;

async function sleepJitter(): Promise<void> {
  const delayMs = randomInt(10, 101);
  await new Promise((resolve) => setTimeout(resolve, delayMs));
}

async function commitWithRetry(session: ClientSession): Promise<void> {
  for (;;) {
    try {
      await session.commitTransaction();
      return;
    } catch (error) {
      if (isUnknownCommitResult(error)) {
        continue;
      }
      throw error;
    }
  }
}

export type PaymentKey = {
  tenantId: string;
  provider: string;
  paymentRef: string;
};

/**
 * Matches the frozen projection hook contract.
 * (defined by block A in src/ingest/projection-hook.ts; implemented here by block D).
 */
export interface PaymentProjector {
  projectPayment(session: ClientSession, key: PaymentKey): Promise<void>;
}

function isProvider(value: string): value is Provider {
  return (providers as readonly string[]).includes(value);
}

/**
 * Real MongoDB PaymentProjector implementation for block D.
 * Runs inside the caller's active transaction session without opening its own
 * session or transaction. Per Nota 05, propagates all errors (including
 * uniq_payment E11000) untouched so the caller's persist loop owns retries.
 */
export function createMongoPaymentProjector(
  db: Db,
  clock: () => Date = () => new Date(),
): PaymentProjector {
  return {
    async projectPayment(
      session: ClientSession,
      key: PaymentKey,
    ): Promise<void> {
      if (!isProvider(key.provider)) {
        throw new Error(`Unsupported payment provider: ${key.provider}`);
      }
      await projectAndUpsertPayment(
        db,
        {
          tenantId: key.tenantId,
          provider: key.provider,
          paymentRef: key.paymentRef,
        },
        clock(),
        session,
      );
    },
  };
}

export async function projectAndUpsertPayment(
  db: Db,
  target: { tenantId: string; provider: Provider; paymentRef: string },
  now: Date,
  session?: ClientSession,
): Promise<PaymentProjection | null> {
  const eventsCol = db.collection<StoredEventDoc>("events");
  const filter = {
    tenantId: target.tenantId,
    provider: target.provider,
    paymentRef: target.paymentRef,
    type: { $ne: "provider.unsupported" as EventType },
  };
  const opts = session ? { session } : {};
  const docs = await eventsCol
    .find(filter, opts)
    .sort(canonicalEventSort)
    .limit(MAX_PROJECTED_EVENTS + 1)
    .toArray();
  if (docs.length === 0) {
    return null;
  }
  const totalEventCount = await eventsCol.countDocuments(filter, opts);
  const projection = projectPayment(docs.map(toProjectable), {
    totalEventCount,
  });
  const fields = toPaymentDocumentFields(projection, now);
  await db.collection("payments").updateOne(
    {
      tenantId: target.tenantId,
      provider: target.provider,
      paymentRef: target.paymentRef,
    },
    {
      $set: fields,
      $inc: { stateVersion: new Int32(1) },
    },
    { upsert: true, ...opts },
  );
  return projection;
}

/**
 * Ingests one or more normalized gateway events (e.g. an Adyen batch) in a
 * single MongoDB transaction with exact E11000 handling by keyPattern:
 * - uniq_event -> duplicate (200), no reprojection
 * - uniq_payment -> concurrent create, abort and retry whole tx up to 5x
 * - uniq_delivery -> logic error, fail without retry
 */
export async function applyGatewayEvents(
  db: Db,
  client: MongoClient,
  input: ApplyEventInput,
): Promise<ApplyEventResult> {
  if (input.events.length === 0) {
    throw new Error("Cannot apply empty event list");
  }

  let writeConflicts = 0;
  let paymentDuplicateRetries = 0;
  let transientRetries = 0;

  // Deduplicate within the incoming batch (keeping first occurrence) and
  // guard BSON Long conversion before opening any transaction (D-S1, D-S2).
  const seenBatchExternalIds = new Set<string>();
  let pendingEvents: NormalizedEvent[] = [];
  for (const normalized of input.events) {
    if (normalized.data !== null && normalized.data.amountMinor !== null) {
      toBsonLong(normalized.data.amountMinor, "event.data.amountMinor");
    }
    if (!seenBatchExternalIds.has(normalized.externalId)) {
      seenBatchExternalIds.add(normalized.externalId);
      pendingEvents.push(normalized);
    }
  }

  for (;;) {
    const session = client.startSession();
    try {
      session.startTransaction({
        readConcern: { level: "majority" },
        writeConcern: { w: "majority" },
      });

      const rawId = new ObjectId();
      await db.collection("raw_payloads").insertOne(
        {
          _id: rawId,
          tenantId: input.tenantId,
          eventId: null,
          body: new Binary(Buffer.from(input.rawBody)),
          contentType: input.contentType,
          receivedAt: input.receivedAt,
        },
        { session },
      );

      const eventIds: ObjectId[] = [];
      const eventTypesInBatch: NormalizedEvent[] = [];
      const paymentTargets = new Map<
        string,
        { tenantId: string; provider: Provider; paymentRef: string }
      >();

      for (const normalized of pendingEvents) {
        const eventId = new ObjectId();
        const dataDoc =
          normalized.data === null
            ? null
            : {
                amountMinor:
                  normalized.data.amountMinor === null
                    ? null
                    : toBsonLong(
                        normalized.data.amountMinor,
                        "event.data.amountMinor",
                      ),
                currency: normalized.data.currency,
                ...(normalized.data.captureRef !== undefined
                  ? { captureRef: normalized.data.captureRef }
                  : {}),
                ...(normalized.data.refundRef !== undefined
                  ? { refundRef: normalized.data.refundRef }
                  : {}),
                ...(normalized.data.disputeRef !== undefined
                  ? { disputeRef: normalized.data.disputeRef }
                  : {}),
              };

        await db.collection("events").insertOne(
          {
            _id: eventId,
            tenantId: input.tenantId,
            connectionId: input.connectionId,
            provider: normalized.provider,
            externalId: normalized.externalId,
            type: normalized.type,
            providerType: normalized.providerType,
            typeRank: new Int32(normalized.typeRank),
            occurredAt: normalized.occurredAt,
            receivedAt: input.receivedAt,
            paymentRef: normalized.paymentRef,
            data: dataDoc,
            rawPayloadId: rawId,
          },
          { session },
        );
        eventIds.push(eventId);
        eventTypesInBatch.push(normalized);

        if (endpointCanDeliver(normalized.type)) {
          const targetKey = `${normalized.provider}\0${normalized.paymentRef}`;
          paymentTargets.set(targetKey, {
            tenantId: input.tenantId,
            provider: normalized.provider,
            paymentRef: normalized.paymentRef,
          });
        }
      }

      if (eventIds.length > 0) {
        await db
          .collection("raw_payloads")
          .updateOne(
            { _id: rawId },
            { $set: { eventId: eventIds[0] as ObjectId } },
            { session },
          );
      }

      let deliveryCount = 0;
      const deliverableIndices: number[] = [];
      for (let i = 0; i < eventTypesInBatch.length; i += 1) {
        const item = eventTypesInBatch[i] as NormalizedEvent;
        if (endpointCanDeliver(item.type)) {
          deliverableIndices.push(i);
        }
      }

      if (deliverableIndices.length > 0) {
        const activeEndpoints = await db
          .collection<{ _id: string; eventTypes: EventType[] }>("endpoints")
          .find({ tenantId: input.tenantId, status: "active" }, { session })
          .toArray();

        for (const index of deliverableIndices) {
          const item = eventTypesInBatch[index] as NormalizedEvent;
          const eventId = eventIds[index] as ObjectId;
          for (const endpoint of activeEndpoints) {
            // Double guard: never deliver provider.unsupported even if a legacy DB row listed it.
            if (
              !endpointCanDeliver(item.type) ||
              !endpoint.eventTypes.includes(item.type)
            ) {
              continue;
            }
            await db.collection("deliveries").insertOne(
              {
                _id: new ObjectId(),
                tenantId: input.tenantId,
                eventId,
                endpointId: endpoint._id,
                status: "PENDING",
                attemptCount: new Int32(0),
                nextAttemptAt: input.receivedAt,
                lockedBy: null,
                lockedUntil: null,
                leaseToken: new Int32(0),
                kind: "original",
                replayOf: null,
                lastError: null,
                createdAt: input.receivedAt,
                updatedAt: input.receivedAt,
              },
              { session },
            );
            deliveryCount += 1;
          }
        }
      }

      const projector = createMongoPaymentProjector(db, () => input.receivedAt);
      for (const target of paymentTargets.values()) {
        await projector.projectPayment(session, target);
      }

      await commitWithRetry(session);

      return {
        status: "accepted",
        effect: paymentTargets.size > 0 ? "projected" : "none",
        eventIds: eventIds.map((id) => id.toHexString()),
        deliveryCount,
        writeConflicts,
        paymentDuplicateRetries,
      };
    } catch (error) {
      if (session.inTransaction()) {
        await session.abortTransaction().catch(() => undefined);
      }
      const dupKind = classifyDuplicateKey(error);
      if (dupKind === "uniq_event") {
        const rawKeyValueExternalId = (error as MongoDuplicateKeyError).keyValue
          ?.externalId;
        const keyValueExternalId =
          typeof rawKeyValueExternalId === "string" &&
          rawKeyValueExternalId.length > 0
            ? rawKeyValueExternalId
            : null;
        const existingDocs = await db
          .collection<{ _id: ObjectId; externalId: string }>("events")
          .find(
            {
              tenantId: input.tenantId,
              connectionId: input.connectionId,
              externalId: {
                $in: pendingEvents.map((event) => event.externalId),
              },
            },
            { projection: { _id: 1, externalId: 1 } },
          )
          .toArray();
        const existingIds = new Set(existingDocs.map((doc) => doc.externalId));
        if (existingIds.size === 0 && keyValueExternalId) {
          existingIds.add(keyValueExternalId);
        }
        const remaining = pendingEvents.filter(
          (event) => !existingIds.has(event.externalId),
        );
        if (remaining.length === 0) {
          const matchedDoc =
            (keyValueExternalId
              ? existingDocs.find(
                  (doc) => doc.externalId === keyValueExternalId,
                )
              : undefined) ?? existingDocs[0];
          return {
            status: "duplicate",
            eventId: matchedDoc ? matchedDoc._id.toHexString() : null,
            externalId: matchedDoc?.externalId ?? keyValueExternalId ?? "",
            writeConflicts,
            paymentDuplicateRetries,
          };
        }
        if (remaining.length === pendingEvents.length) {
          transientRetries += 1;
          if (transientRetries >= MAX_TRANSIENT_TX_RETRIES) {
            return {
              status: "retry_later",
              writeConflicts,
              paymentDuplicateRetries,
            };
          }
          await sleepJitter();
          continue;
        }
        pendingEvents = remaining;
        continue;
      }
      if (dupKind === "uniq_payment") {
        paymentDuplicateRetries += 1;
        if (paymentDuplicateRetries >= MAX_PAYMENT_CREATE_RETRIES) {
          return {
            status: "retry_later",
            writeConflicts,
            paymentDuplicateRetries,
          };
        }
        await sleepJitter();
        continue;
      }
      if (dupKind === "uniq_delivery") {
        throw new Error(
          "internal_error: duplicate original delivery for new event",
        );
      }
      if (isTransientTxError(error)) {
        writeConflicts += 1;
        transientRetries += 1;
        if (transientRetries >= MAX_TRANSIENT_TX_RETRIES) {
          return {
            status: "retry_later",
            writeConflicts,
            paymentDuplicateRetries,
          };
        }
        await sleepJitter();
        continue;
      }
      throw error;
    } finally {
      await session.endSession();
    }
  }
}

export async function reprojectAllPayments(
  db: Db,
  client: MongoClient,
  now: Date = new Date(),
): Promise<{ reprojected: number }> {
  const keys = await db
    .collection<StoredEventDoc>("events")
    .aggregate<{ tenantId: string; provider: Provider; paymentRef: string }>([
      { $match: { type: { $ne: "provider.unsupported" } } },
      {
        $group: {
          _id: {
            tenantId: "$tenantId",
            provider: "$provider",
            paymentRef: "$paymentRef",
          },
        },
      },
      {
        $project: {
          _id: 0,
          tenantId: "$_id.tenantId",
          provider: "$_id.provider",
          paymentRef: "$_id.paymentRef",
        },
      },
    ])
    .toArray();

  let reprojected = 0;
  for (const target of keys) {
    const session = client.startSession();
    try {
      await session.withTransaction(async () => {
        const result = await projectAndUpsertPayment(db, target, now, session);
        if (result) {
          reprojected += 1;
        }
      });
    } finally {
      await session.endSession();
    }
  }
  return { reprojected };
}
