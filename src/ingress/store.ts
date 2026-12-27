import { randomInt } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  Binary,
  type ClientSession,
  type Db,
  Long,
  MongoServerError,
  ObjectId,
} from "mongodb";
import type { Provider } from "../domain/catalog.ts";
import type { NormalizedEvent } from "../gateways/gateway.ts";
import {
  noopProjector,
  type PaymentProjector,
} from "../ingest/projection-hook.ts";
import { validCarrier } from "../telemetry.ts";
import { IngressError } from "./adapter.ts";
import { runIngressTransaction, withinIngressDeadline } from "./transaction.ts";

export type Connection = {
  _id: string;
  tenantId: string;
  provider: Provider;
  status: "active" | "disabled";
  signing: { secretRef: string; toleranceSec: number };
};
type Receipt = { eventId: ObjectId; status: "duplicate" | "accepted" };
export type Envelope = {
  connection: Connection;
  body: Buffer;
  contentType: string;
  receivedAt: Date;
};
export function auditRaw(
  db: Db,
  input: Envelope,
  eventId: ObjectId | null,
  session?: ClientSession,
) {
  return db.collection("raw_payloads").insertOne(
    {
      tenantId: input.connection.tenantId,
      eventId,
      body: new Binary(input.body),
      contentType: input.contentType,
      receivedAt: input.receivedAt,
    },
    { session },
  );
}
function duplicateKey(err: unknown, keys: string[]): boolean {
  if (!(err instanceof MongoServerError) || err.code !== 11000) return false;
  const pattern = err.keyPattern ?? err.keyValue;
  return (
    !!pattern &&
    Object.keys(pattern).length === keys.length &&
    keys.every((key) => Object.hasOwn(pattern, key))
  );
}
class TraceWriteFailed extends Error {}
class ExistingEvent extends Error {
  readonly externalId: string;
  constructor(externalId: string) {
    super();
    this.externalId = externalId;
  }
}
async function insertEvent(
  db: Db,
  session: ClientSession,
  input: Envelope,
  event: NormalizedEvent,
  projector: PaymentProjector,
  remaining: () => number,
  traceparent?: string,
): Promise<Receipt> {
  const tenantId = input.connection.tenantId;
  const eventId = new ObjectId();
  const rawId = new ObjectId();
  const now = input.receivedAt;
  const data =
    event.data === null
      ? null
      : {
          ...event.data,
          amountMinor:
            event.data.amountMinor === null
              ? null
              : Long.fromBigInt(event.data.amountMinor),
        };
  try {
    await db.collection("events").insertOne(
      {
        ...event,
        _id: eventId,
        connectionId: input.connection._id,
        tenantId,
        receivedAt: now,
        rawPayloadId: rawId,
        data,
      },
      { session },
    );
  } catch (err) {
    if (duplicateKey(err, ["tenantId", "connectionId", "externalId"]))
      throw new ExistingEvent(event.externalId);
    throw err;
  }
  remaining();
  await db.collection("raw_payloads").insertOne(
    {
      _id: rawId,
      tenantId,
      eventId,
      body: new Binary(input.body),
      contentType: input.contentType,
      receivedAt: now,
    },
    { session },
  );
  if (validCarrier(traceparent)) {
    remaining();
    try {
      await db
        .collection("event_traces")
        .insertOne({ _id: eventId, tenantId, traceparent }, { session });
    } catch {
      throw new TraceWriteFailed();
    }
  }
  if (event.type !== "provider.unsupported") {
    const endpoints = db.collection<{
      _id: string;
      status: string;
      eventTypes: string[];
      tenantId: string;
    }>("endpoints");
    remaining();
    const selected = await endpoints
      .find(
        { tenantId, status: "active", eventTypes: event.type },
        { session, projection: { _id: 1 } },
      )
      .toArray();
    remaining();
    if (selected.length)
      await db.collection("deliveries").insertMany(
        selected.map((endpoint) => ({
          tenantId,
          eventId,
          endpointId: endpoint._id,
          status: "PENDING",
          attemptCount: 0,
          leaseToken: 0,
          lockedBy: null,
          lockedUntil: null,
          nextAttemptAt: now,
          kind: "original",
          replayOf: null,
          lastError: null,
          createdAt: now,
          updatedAt: now,
        })),
        { session },
      );
    remaining();
    await projector.projectPayment(session, {
      tenantId,
      provider: event.provider,
      paymentRef: event.paymentRef,
    });
  }
  return { eventId, status: "accepted" };
}
export async function persist(
  db: Db,
  input: Envelope,
  events: NormalizedEvent[],
  projector: PaymentProjector = noopProjector,
  traceparents: readonly (string | undefined)[] = [],
) {
  return withinIngressDeadline(async (remaining) => {
    const existing = new Map<string, Receipt>();
    let writeTraces = true;
    let paymentConflicts = 0;
    const session = db.client.startSession();
    try {
      while (true) {
        try {
          return await runIngressTransaction(session, remaining, async () => {
            const receipts: Receipt[] = [];
            // Only receipts from committed events survive a transaction retry.
            const duplicates = new Map(existing);
            for (const [index, event] of events.entries()) {
              remaining();
              const known = duplicates.get(event.externalId);
              if (known) {
                receipts.push(known);
                continue;
              }
              const receipt = await insertEvent(
                db,
                session,
                input,
                event,
                projector,
                remaining,
                writeTraces ? traceparents[index] : undefined,
              );
              receipts.push(receipt);
              duplicates.set(event.externalId, {
                eventId: receipt.eventId,
                status: "duplicate",
              });
            }
            return receipts;
          });
        } catch (err) {
          remaining();
          if (writeTraces && err instanceof TraceWriteFailed) {
            writeTraces = false;
            continue;
          }
          if (err instanceof ExistingEvent) {
            const match = await db.collection("events").findOne(
              {
                tenantId: input.connection.tenantId,
                connectionId: input.connection._id,
                externalId: err.externalId,
              },
              { projection: { _id: 1 } },
            );
            if (!match) throw new IngressError(503, "retry_later");
            existing.set(err.externalId, {
              eventId: match._id,
              status: "duplicate",
            });
            continue;
          }
          if (
            err instanceof MongoServerError &&
            err.keyPattern &&
            duplicateKey(err, ["tenantId", "provider", "paymentRef"])
          ) {
            if (++paymentConflicts >= 5)
              throw new IngressError(503, "retry_later");
            await delay(Math.min(remaining(), randomInt(10, 101)));
            continue;
          }
          if (duplicateKey(err, ["eventId", "endpointId"]))
            throw new IngressError(500, "internal_error");
          throw err;
        }
      }
    } finally {
      await session.endSession();
    }
  });
}
