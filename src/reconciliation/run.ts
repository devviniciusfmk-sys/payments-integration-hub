import {
  type AnyBulkWriteOperation,
  type ClientSession,
  type Db,
  MongoServerError,
  type ObjectId,
} from "mongodb";
import {
  openDiscrepancy,
  openDiscrepancyIndex,
} from "../../migrations/0003-discrepancy-open-key.ts";
import { compare, type Difference, type Projection } from "./compare.ts";
import {
  epoch,
  type FakePayment,
  fakePaymentSchema,
  type Gateway,
  type Scope,
  scopeSchema,
} from "./gateway.ts";

type AbortReason =
  | "stale_snapshot"
  | "no_connections"
  | "tenant_mismatch"
  | "provider_mismatch"
  | "duplicate_payment_ref"
  | "gateway_error";

export type ReconciliationSummary = Scope & {
  asOf: Date;
  scanned: number;
  opened: number;
  updated: number;
  resolved: number;
  aborted: boolean;
  reason: AbortReason | null;
};

type Fence = Scope & { _id: string; asOf: Date; updatedAt: Date };
type Discrepancy = Scope &
  Difference & {
    _id: ObjectId;
    paymentRef: string;
    detectedAt: Date;
    resolvedAt: Date | null;
  };

class ReconciliationWriteConflict extends Error {}

function summary(
  scope: Scope,
  asOf: Date,
  reason: AbortReason | null = null,
): ReconciliationSummary {
  return {
    ...scope,
    asOf,
    scanned: 0,
    opened: 0,
    updated: 0,
    resolved: 0,
    aborted: reason !== null,
    reason,
  };
}

function connectionIds(db: Db, scope: Scope, session?: ClientSession) {
  return db
    .collection<{ _id: string }>("connections")
    .find(scope, { projection: { _id: 1 }, session })
    .sort({ _id: 1 })
    .map((doc) => doc._id)
    .toArray();
}

async function gatewayRows(
  gateway: Gateway,
  scope: Scope,
  ids: string[],
  asOf: Date,
) {
  const rows = new Map<string, FakePayment>();
  for (const connectionId of ids) {
    let page: readonly unknown[];
    try {
      page = await gateway.list({
        connectionId,
        from: epoch,
        to: asOf.toISOString(),
      });
    } catch {
      return { reason: "gateway_error" } as const;
    }
    if (!Array.isArray(page)) return { reason: "gateway_error" } as const;
    for (const row of page) {
      const parsed = fakePaymentSchema.safeParse(row);
      if (!parsed.success) return { reason: "gateway_error" } as const;
      const item = parsed.data;
      if (item.tenantId !== scope.tenantId)
        return { reason: "tenant_mismatch" } as const;
      if (item.provider !== scope.provider)
        return { reason: "provider_mismatch" } as const;
      const occurredAt = Date.parse(item.occurredAt);
      if (
        item.connectionId !== connectionId ||
        !Number.isFinite(occurredAt) ||
        occurredAt < 0 ||
        occurredAt >= asOf.getTime()
      ) {
        return { reason: "gateway_error" } as const;
      }
      if (rows.has(item.paymentRef))
        return { reason: "duplicate_payment_ref" } as const;
      rows.set(item.paymentRef, item);
    }
  }
  return { rows };
}

async function applyDifferences(
  db: Db,
  session: ClientSession,
  scope: Scope,
  asOf: Date,
  gateway: Map<string, FakePayment>,
) {
  const hub = new Map<string, Projection>();
  const future = new Set<string>();
  const projection = {
    _id: 0,
    paymentRef: 1,
    capturedMinor: 1,
    state: 1,
    currency: 1,
    currencyConflict: 1,
    lastEventAt: 1,
  };
  for await (const payment of db
    .collection<Projection>("payments")
    .find<Projection>(scope, { session, projection, promoteLongs: false })) {
    if (payment.lastEventAt >= asOf) future.add(payment.paymentRef);
    else hub.set(payment.paymentRef, payment);
  }

  const result = summary(scope, asOf);
  const presentKinds = new Map<string, Set<Difference["kind"]>>();
  const writes: AnyBulkWriteOperation<Discrepancy>[] = [];
  for (const paymentRef of new Set([...hub.keys(), ...gateway.keys()])) {
    if (future.has(paymentRef)) continue;
    result.scanned++;
    const differences = compare(
      scope.provider,
      gateway.get(paymentRef),
      hub.get(paymentRef),
    );
    presentKinds.set(paymentRef, new Set(differences.map(({ kind }) => kind)));
    for (const { kind, expected, found } of differences) {
      const key = { ...scope, paymentRef, kind };
      writes.push({
        updateOne: {
          filter: { ...key, ...openDiscrepancy },
          update: {
            $setOnInsert: { ...key, detectedAt: asOf, resolvedAt: null },
            $set: { expected, found },
          },
          upsert: true,
        },
      });
    }
  }

  const discrepancies = db.collection<Discrepancy>("discrepancies");
  const close: ObjectId[] = [];
  const open = discrepancies.find<
    Pick<Discrepancy, "_id" | "kind" | "paymentRef">
  >(
    { ...scope, ...openDiscrepancy },
    {
      session,
      hint: openDiscrepancyIndex,
      projection: { paymentRef: 1, kind: 1 },
    },
  );
  for await (const { _id, kind, paymentRef } of open) {
    if (!future.has(paymentRef) && !presentKinds.get(paymentRef)?.has(kind))
      close.push(_id);
  }

  if (writes.length) {
    try {
      const written = await discrepancies.bulkWrite(writes, { session });
      result.opened = written.upsertedCount;
      result.updated = written.modifiedCount;
    } catch (error) {
      if (error instanceof MongoServerError && error.code === 11000)
        throw new ReconciliationWriteConflict();
      throw error;
    }
  }
  const closeBatchSize = 500;
  for (let offset = 0; offset < close.length; offset += closeBatchSize) {
    const written = await discrepancies.updateMany(
      {
        ...scope,
        ...openDiscrepancy,
        _id: { $in: close.slice(offset, offset + closeBatchSize) },
      },
      { $set: { resolvedAt: asOf } },
      { session },
    );
    result.resolved += written.modifiedCount;
  }
  return result;
}

export async function reconcile(
  db: Db,
  gateway: Gateway,
  scope: Scope,
  asOf = new Date(),
  observeTransactionMs?: (durationMs: number) => void,
) {
  const pair = scopeSchema.parse(scope);
  if (!Number.isFinite(asOf.getTime()) || asOf.getTime() <= 0)
    throw new Error("Invalid reconciliation time");
  const cutoff = new Date(asOf);
  const ids = await connectionIds(db, pair);
  if (!ids.length) return summary(pair, cutoff, "no_connections");
  const snapshot = await gatewayRows(gateway, pair, ids, cutoff);
  if (snapshot.reason) return summary(pair, cutoff, snapshot.reason);

  const id = `${pair.tenantId}:${pair.provider}`;
  const runs = db.collection<Fence>("reconciliation_runs");
  const transaction = () =>
    db.client.withSession((session) =>
      session.withTransaction(
        async () => {
          const previous = await runs.findOne({ _id: id }, { session });
          if (
            previous &&
            (previous.tenantId !== pair.tenantId ||
              previous.provider !== pair.provider)
          ) {
            throw new Error("Invalid reconciliation scope in database");
          }
          if (previous && previous.asOf >= cutoff)
            return summary(pair, cutoff, "stale_snapshot");

          const current = await connectionIds(db, pair, session);
          if (!current.length) return summary(pair, cutoff, "no_connections");
          if (
            current.length !== ids.length ||
            current.some((item, index) => item !== ids[index])
          ) {
            return summary(pair, cutoff, "gateway_error");
          }
          const fence = { ...pair, asOf: cutoff, updatedAt: new Date() };
          if (previous) {
            await runs.updateOne(
              { _id: id, ...pair },
              { $set: fence },
              { session },
            );
          } else {
            try {
              await runs.insertOne({ _id: id, ...fence }, { session });
            } catch (error) {
              if (error instanceof MongoServerError && error.code === 11000)
                throw new ReconciliationWriteConflict();
              throw error;
            }
          }
          return applyDifferences(db, session, pair, cutoff, snapshot.rows);
        },
        { readConcern: { level: "snapshot" }, writeConcern: { w: "majority" } },
      ),
    );

  const startedAt = observeTransactionMs ? performance.now() : 0;
  try {
    try {
      return await transaction();
    } catch (error) {
      if (!(error instanceof ReconciliationWriteConflict)) throw error;
      // A competing insert can surface as E11000 instead of a retryable error.
      // Open a fresh transaction and read the fence again.
      return await transaction();
    }
  } finally {
    observeTransactionMs?.(performance.now() - startedAt);
  }
}
