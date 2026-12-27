import { decodeGlobalID, encodeGlobalID } from "@pothos/plugin-relay";
import DataLoader from "dataloader";
import type { Binary, Db, Document, ObjectId } from "mongodb";
import type { Config } from "../config.ts";
import type { EventType } from "../domain/catalog.ts";
import type { Page, PageContext } from "./pagination.ts";
import type { EventView, MovementView, PaymentView } from "./schema.ts";

type Row = { _id: ObjectId };
type Minor = { toString(): string };
type MovementRow = Omit<MovementView, "amountMinor"> & { amountMinor: Minor };
type PaymentRow = Row &
  Omit<
    PaymentView,
    | "id"
    | "lastEventAt"
    | "capturedMinor"
    | "refundAppliedMinor"
    | "refundAwaitingCaptureMinor"
    | "chargebackAppliedMinor"
    | "netMinor"
    | "captures"
    | "refunds"
    | "disputes"
  > & {
    lastEventAt: Date;
    capturedMinor: Minor;
    refundAppliedMinor: Minor;
    refundAwaitingCaptureMinor: Minor;
    chargebackAppliedMinor: Minor;
    netMinor: Minor;
    captures: MovementRow[];
    refunds: MovementRow[];
    disputes: MovementRow[];
  };
export type EventRow = Row &
  Omit<EventView, "id"> & {
    receivedAt: Date;
    occurredAt: Date;
    rawPayloadId: ObjectId;
  };
export const statuses = [
  "PENDING",
  "IN_FLIGHT",
  "SUCCEEDED",
  "DEAD",
  "CANCELLED",
] as const;
export type DeliveryRow = Row & {
  eventId: ObjectId;
  endpointId: string;
  status: (typeof statuses)[number];
  attemptCount: number;
  createdAt: Date;
  updatedAt: Date;
};
export type AttemptRow = Row & {
  startedAt: Date;
  finishedAt: Date;
  attemptNo: number;
  outcome: string;
  httpStatus: number | null;
  durationMs: number;
};
export type DiscrepancyRow = Row & {
  kind: string;
  paymentRef: string;
  detectedAt: Date;
  resolvedAt: Date | null;
};
export type RawPayloadRow = Row & {
  eventId: ObjectId;
  contentType: string;
  sizeBytes: number;
  body?: Binary;
  receivedAt: Date;
};
type RelatedPage = { parent: ObjectId; page: Page };

export function readId(
  global: string | number,
  type: string,
  pattern = /^[a-f0-9]{24}$/,
): string | null {
  try {
    const input = String(global);
    if (input.length > 128) {
      return null;
    }
    const { typename, id } = decodeGlobalID(input);
    return typename === type &&
      pattern.test(id) &&
      encodeGlobalID(type, id) === input
      ? id
      : null;
  } catch {
    return null;
  }
}

type Sort = {
  field: string;
  order: 1 | -1;
  key: (value: number) => number | Date;
};

function keyset(sort: Sort, page: Page): Document {
  if (!page.after) {
    return {};
  }
  const key = sort.key(page.after.sortKey);
  const op = sort.order === 1 ? "$gt" : "$lt";
  return {
    $or: [
      { [sort.field]: { [op]: key } },
      { [sort.field]: key, _id: { [op]: page.after.id } },
    ],
  };
}

function rowMap<T extends Row>(docs: T[]) {
  return new Map(docs.map((doc) => [doc._id.toHexString(), doc]));
}

function singleRows<T extends Row>(
  db: Db,
  collection: string,
  tenantId: string,
) {
  return new DataLoader<ObjectId, T | null, string>(
    async (ids) => {
      const rows = rowMap(
        await db
          .collection(collection)
          .find<T>({ tenantId, _id: { $in: [...ids] } })
          .toArray(),
      );
      return ids.map((id) => rows.get(id.toHexString()) ?? null);
    },
    { cacheKeyFn: (id) => `${tenantId}:${id.toHexString()}` },
  );
}

function pageKey(page: Page): string {
  return JSON.stringify([
    page.first,
    page.after?.sortKey,
    page.after?.id.toHexString(),
  ]);
}

function relatedRows<T extends Row>(
  db: Db,
  tenantId: string,
  parentCollection: string,
  collection: string,
  foreignField: string,
  sort: Sort,
) {
  return new DataLoader<RelatedPage, T[], string>(
    async (keys) => {
      const groups = Map.groupBy(keys, ({ page }) => pageKey(page));
      const pages = await Promise.all(
        [...groups].map(async ([group, keys]) => {
          const { page } = keys[0];
          const rows = await db
            .collection(parentCollection)
            .aggregate<{ _id: ObjectId; rows: T[] }>([
              {
                $match: {
                  tenantId,
                  _id: { $in: keys.map(({ parent }) => parent) },
                },
              },
              {
                $lookup: {
                  from: collection,
                  localField: "_id",
                  foreignField,
                  pipeline: [
                    { $match: { tenantId, ...keyset(sort, page) } },
                    { $sort: { [sort.field]: sort.order, _id: sort.order } },
                    { $limit: page.first + 1 },
                  ],
                  as: "rows",
                },
              },
              { $project: { rows: 1 } },
            ])
            .toArray();
          return [group, rowMap(rows)] as const;
        }),
      );
      const byPage = new Map(pages);
      return keys.map(
        ({ parent, page }) =>
          byPage.get(pageKey(page))?.get(parent.toHexString())?.rows ?? [],
      );
    },
    {
      cacheKeyFn: ({ parent, page }) =>
        `${tenantId}:${parent.toHexString()}:${pageKey(page)}`,
    },
  );
}

const newest = (field: string): Sort => ({
  field,
  order: -1,
  key: (value) => new Date(value),
});

export function readStore(
  db: Db,
  tenantId: string,
  rawPayloadTtlDays: number,
  role: Config["authTokens"][string]["role"],
) {
  const list = <T extends Row>(
    collection: string,
    dateField: string,
    page: Page,
    filter: Document,
    hint?: string,
  ) =>
    db
      .collection(collection)
      .find<T>(
        { tenantId, ...filter, ...keyset(newest(dateField), page) },
        { hint },
      )
      .sort({ [dateField]: -1, _id: -1 })
      .limit(page.first + 1)
      .toArray();
  return {
    event: singleRows<EventRow>(db, "events", tenantId),
    payment: singleRows<PaymentRow>(db, "payments", tenantId),
    delivery: singleRows<DeliveryRow>(db, "deliveries", tenantId),
    eventDeliveries: relatedRows<DeliveryRow>(
      db,
      tenantId,
      "events",
      "deliveries",
      "eventId",
      { field: "createdAt", order: 1, key: (value) => new Date(value) },
    ),
    deliveryAttempts: relatedRows<AttemptRow>(
      db,
      tenantId,
      "deliveries",
      "delivery_attempts",
      "deliveryId",
      { field: "attemptNo", order: 1, key: (value) => value },
    ),
    rawPayload: new DataLoader<EventRow, RawPayloadRow | null, string>(
      async (events) => {
        const rows = rowMap(
          await db
            .collection("raw_payloads")
            .aggregate<RawPayloadRow>([
              {
                $match: {
                  tenantId,
                  receivedAt: {
                    $gt: new Date(Date.now() - rawPayloadTtlDays * 86_400_000),
                  },
                  $or: events.map((event) => ({
                    _id: event.rawPayloadId,
                    eventId: event._id,
                  })),
                },
              },
              {
                $project: {
                  eventId: 1,
                  contentType: 1,
                  receivedAt: 1,
                  sizeBytes: { $binarySize: "$body" },
                  ...(role === "operator" ? { body: 1 } : {}),
                },
              },
            ])
            .toArray(),
        );
        return events.map((event) => {
          const payload = rows.get(event.rawPayloadId.toHexString());
          return payload?.eventId.equals(event._id) ? payload : null;
        });
      },
      {
        cacheKeyFn: (event) =>
          `${tenantId}:${event._id.toHexString()}:${event.rawPayloadId.toHexString()}`,
      },
    ),
    events(
      page: Page,
      bounds: { start?: Date; end?: Date; type?: EventType | null },
    ) {
      const { start, end, type } = bounds;
      return list<EventRow>("events", "receivedAt", page, {
        ...(type ? { type } : {}),
        ...(start || end
          ? {
              receivedAt: {
                ...(start ? { $gte: start } : {}),
                ...(end ? { $lt: end } : {}),
              },
            }
          : {}),
      });
    },
    deliveries(page: Page, status?: DeliveryRow["status"] | null) {
      return list<DeliveryRow>(
        "deliveries",
        "updatedAt",
        page,
        { status: status ?? { $in: [...statuses] } },
        "by_tenant_status",
      );
    },
    discrepancies(page: Page, open?: boolean | null) {
      const filter =
        open == null ? {} : { resolvedAt: open ? null : { $ne: null } };
      return list<DiscrepancyRow>(
        "discrepancies",
        "detectedAt",
        page,
        filter,
        open ? "graphql_open_detected" : "graphql_by_detected",
      );
    },
  };
}

export type ReadContext = PageContext & {
  writes: Pick<
    Config,
    | "allowPrivateDestinations"
    | "encryptionKeys"
    | "encryptionActiveKey"
    | "idempotencyTtlHours"
  >;
  signal: AbortSignal;
  subscriber: string;
  role: Config["authTokens"][string]["role"];
  db: Db;
  now: () => number;
  reads: ReturnType<typeof readStore>;
};

export function paymentView(row: PaymentRow): PaymentView {
  const movement = (value: MovementRow): MovementView => ({
    ...value,
    amountMinor: value.amountMinor.toString(),
  });
  return {
    ...row,
    id: encodeGlobalID("Payment", row._id.toHexString()),
    lastEventAt: row.lastEventAt.toISOString(),
    capturedMinor: row.capturedMinor.toString(),
    refundAppliedMinor: row.refundAppliedMinor.toString(),
    refundAwaitingCaptureMinor: row.refundAwaitingCaptureMinor.toString(),
    chargebackAppliedMinor: row.chargebackAppliedMinor.toString(),
    netMinor: row.netMinor.toString(),
    captures: row.captures.map(movement),
    refunds: row.refunds.map(movement),
    disputes: row.disputes.map(movement),
  };
}
