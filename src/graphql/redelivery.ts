import { type ClientSession, ObjectId } from "mongodb";
import type { Endpoint } from "../worker/secrets.ts";
import { type Missing, once } from "./commands.ts";
import { endpointKey, missing } from "./endpoints.ts";
import { badInput } from "./pagination.ts";
import { type DeliveryRow, type ReadContext, readId } from "./read-store.ts";

export type Retried = { __typename: "DeliveryRetried"; deliveryId: string };
export type NotFound = { __typename: "DeliveryNotFound" };
export type NotRetryable = {
  __typename: "DeliveryNotRetryable";
  status: DeliveryRow["status"];
};
export type Replay = {
  __typename: "ReplayResult";
  count: number;
  dryRun: boolean;
};
export type TooLarge = {
  __typename: "ReplayTooLarge";
  count: number;
  max: number;
};
type Id = string | number;
type Filter = {
  endpointId?: Id | null;
  receivedFrom?: string | null;
  receivedTo?: string | null;
  eventIds?: readonly Id[] | null;
};
const max = 10000;

// Serialize with the worker's 410 transaction, which disables the endpoint and cancels outstanding jobs.
async function reserve(
  ctx: ReadContext,
  ids: string[],
  session: ClientSession,
) {
  const result = await ctx.db.collection<Endpoint>("endpoints").updateMany(
    {
      tenantId: ctx.tenantId,
      _id: { $in: ids },
      status: { $ne: "disabled" },
    },
    { $inc: { version: 1 }, $set: { updatedAt: new Date() } },
    { session },
  );
  if (result.matchedCount !== ids.length)
    throw new Error("Endpoint set changed");
}

export function retryDelivery(
  ctx: ReadContext,
  args: { deliveryId: Id; idempotencyKey: string },
) {
  const tenantId = ctx.tenantId;
  return once<Retried | NotFound | NotRetryable>(
    ctx,
    "retryDelivery",
    args,
    async (session) => {
      const id = readId(args.deliveryId, "Delivery");
      const jobs = ctx.db.collection<DeliveryRow & { tenantId: string }>(
        "deliveries",
      );
      const job =
        id &&
        (await jobs.findOne({ _id: new ObjectId(id), tenantId }, { session }));
      if (!job) return { __typename: "DeliveryNotFound" };
      const { status, endpointId } = job;
      if (
        !["DEAD", "CANCELLED"].includes(status) ||
        !(await ctx.db
          .collection<Endpoint>("endpoints")
          .findOne(
            { _id: endpointId, tenantId, status: { $ne: "disabled" } },
            { session, projection: { _id: 1 } },
          ))
      )
        return { __typename: "DeliveryNotRetryable", status };
      await reserve(ctx, [endpointId], session);
      const now = new Date();
      // Keep leaseToken monotonic: it also numbers the immutable attempt history.
      const result = await jobs.updateOne(
        { _id: job._id, tenantId, status },
        {
          $set: {
            status: "PENDING",
            attemptCount: 0,
            lockedBy: null,
            lockedUntil: null,
            nextAttemptAt: now,
            updatedAt: now,
            lastError: null,
          },
        },
        { session },
      );
      if (!result.matchedCount) throw new Error("Delivery changed");
      return {
        __typename: "DeliveryRetried",
        deliveryId: String(args.deliveryId),
      };
    },
  );
}

function selectEvents(filter: Filter) {
  const { eventIds, receivedFrom, receivedTo } = filter;
  if (eventIds != null) {
    if (
      !eventIds.length ||
      eventIds.length > 500 ||
      receivedFrom != null ||
      receivedTo != null
    )
      throw badInput("Expected 1–500 event IDs without a time range");
    return {
      _id: {
        $in: eventIds.map((global) => {
          const value = readId(global, "PaymentEvent");
          if (!value) throw badInput("Invalid event ID");
          return new ObjectId(value);
        }),
      },
    };
  }
  if (filter.endpointId == null || !receivedFrom || !receivedTo)
    throw badInput("Endpoint and time range required");
  const from = new Date(receivedFrom),
    to = new Date(receivedTo);
  if (to <= from || to.getTime() - from.getTime() > 604800000)
    throw badInput("Expected a range of at most seven days");
  return { receivedAt: { $gte: from, $lt: to } };
}

type Original = { _id: ObjectId; endpointId: string; eventId: ObjectId };
export function replayEvents(
  ctx: ReadContext,
  args: { filter: Filter; dryRun?: boolean | null; idempotencyKey: string },
) {
  const { db, tenantId } = ctx;
  const { filter } = args;
  const dryRun = args.dryRun ?? false;
  const eventMatch = selectEvents(filter);
  return once<Replay | TooLarge | Missing>(
    ctx,
    "replayEvents",
    args,
    async (session) => {
      const endpointId =
        filter.endpointId == null ? null : endpointKey(filter.endpointId);
      if (
        filter.endpointId != null &&
        (!endpointId ||
          !(await db
            .collection<Endpoint>("endpoints")
            .findOne(
              { _id: endpointId, tenantId, status: { $ne: "disabled" } },
              { session, projection: { _id: 1 } },
            )))
      )
        return missing;
      const pipeline = [
        { $match: { tenantId, ...eventMatch } },
        {
          $lookup: {
            from: "deliveries",
            localField: "_id",
            foreignField: "eventId",
            pipeline: [
              {
                $match: {
                  tenantId,
                  kind: "original",
                  ...(endpointId ? { endpointId } : {}),
                },
              },
              { $project: { _id: 1, eventId: 1, endpointId: 1 } },
            ],
            as: "original",
          },
        },
        { $unwind: "$original" },
        { $replaceWith: "$original" },
        {
          $lookup: {
            from: "endpoints",
            localField: "endpointId",
            foreignField: "_id",
            pipeline: [
              { $match: { tenantId, status: { $ne: "disabled" } } },
              { $project: { _id: 1 } },
            ],
            as: "endpoint",
          },
        },
        { $match: { "endpoint.0": { $exists: true } } },
        { $project: { endpoint: 0 } },
      ];
      const events = db.collection("events");
      const count =
        (
          await events
            .aggregate<{ count: number }>([...pipeline, { $count: "count" }], {
              session,
            })
            .next()
        )?.count ?? 0;
      if (count > max) return { __typename: "ReplayTooLarge", count, max };
      if (count && !dryRun) {
        const originals = await events
          .aggregate<Original>(pipeline, { session })
          .toArray();
        await reserve(
          ctx,
          [...new Set(originals.map((d) => d.endpointId))],
          session,
        );
        const now = new Date();
        await db.collection("deliveries").insertMany(
          originals.map((d) => ({
            _id: new ObjectId(),
            tenantId,
            eventId: d.eventId,
            endpointId: d.endpointId,
            status: "PENDING",
            attemptCount: 0,
            nextAttemptAt: now,
            lockedBy: null,
            lockedUntil: null,
            leaseToken: 0,
            kind: "replay",
            replayOf: d._id,
            lastError: null,
            createdAt: now,
            updatedAt: now,
          })),
          { session },
        );
      }
      return { __typename: "ReplayResult", count, dryRun };
    },
  );
}
