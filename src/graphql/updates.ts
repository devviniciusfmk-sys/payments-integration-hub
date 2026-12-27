import { createHash } from "node:crypto";
import { encodeGlobalID } from "@pothos/plugin-relay";
import { GraphQLError } from "graphql";
import type { Document, Timestamp } from "mongodb";
import type { Endpoint } from "../worker/secrets.ts";
import { endpointKey } from "./endpoints.ts";
import { badInput } from "./pagination.ts";
import type { DeliveryRow, ReadContext } from "./read-store.ts";

export type Update = {
  kind: "updated" | "resync";
  deliveryId: string | null;
  endpointId: string | null;
  status: DeliveryRow["status"] | null;
  updatedAt: string | null;
};
type Change = {
  _id: Document;
  fullDocument: DeliveryRow & { tenantId: string };
};
type Checkpoint = { _id: string; resumeToken: Document; updatedAt: Date };

async function currentTime(ctx: ReadContext): Promise<Timestamp> {
  const { operationTime } = await ctx.db.command({ hello: 1 });
  if (!operationTime) throw new Error("Replica set clock unavailable");
  return operationTime;
}

export async function subscribeUpdates(
  ctx: ReadContext,
  id?: string | number | null,
  consumerId?: string | null,
) {
  const { db, tenantId } = ctx;
  if (consumerId != null && !/^[a-zA-Z0-9_-]{1,64}$/.test(consumerId))
    throw badInput("Invalid consumer ID");
  const start = await currentTime(ctx);
  const endpointId = id == null ? null : endpointKey(id);
  if (
    id != null &&
    (!endpointId ||
      !(await db
        .collection<Endpoint>("endpoints")
        .findOne({ _id: endpointId, tenantId }, { projection: { _id: 1 } })))
  ) {
    throw new GraphQLError("NotFound", { extensions: { code: "NOT_FOUND" } });
  }
  // A reader on a different tenant, credential or filter must not advance this offset.
  const key = createHash("sha256")
    .update(
      JSON.stringify([
        "deliveryUpdated",
        tenantId,
        ctx.subscriber,
        endpointId,
        consumerId ?? null,
      ]),
    )
    .digest("hex");
  // Anchor before the first SSE response, even if no delivery has ever been published.
  const saved = await db
    .collection<Checkpoint>("change_stream_tokens")
    .findOneAndUpdate(
      { _id: key },
      {
        $setOnInsert: {
          resumeToken: { startAtOperationTime: start },
          updatedAt: new Date(),
        },
      },
      { upsert: true, returnDocument: "after" },
    );
  if (!saved) throw new Error("Missing subscription checkpoint");
  return updates(ctx, key, endpointId, saved.resumeToken);
}

async function* updates(
  ctx: ReadContext,
  _id: string,
  endpointId: string | null,
  token: Document,
): AsyncGenerator<Update> {
  const { db, tenantId, signal } = ctx;
  const checkpoints = db.collection<Checkpoint>("change_stream_tokens");

  const pipeline = [
    {
      $match: {
        operationType: { $in: ["insert", "update", "replace"] },
        "fullDocument.tenantId": tenantId,
        ...(endpointId ? { "fullDocument.endpointId": endpointId } : {}),
      },
    },
  ];
  while (!signal.aborted) {
    const stream = db
      .collection("deliveries")
      .watch<Document, Change>(pipeline, {
        fullDocument: "updateLookup",
        maxAwaitTimeMS: 500,
        ...(token.startAtOperationTime
          ? { startAtOperationTime: token.startAtOperationTime }
          : { startAfter: token }),
      });
    try {
      while (!signal.aborted) {
        const change = await stream.tryNext();
        if (!change) continue;
        const row = change.fullDocument;
        if (
          !row ||
          row.tenantId !== tenantId ||
          (endpointId && row.endpointId !== endpointId)
        )
          continue;
        yield {
          kind: "updated",
          deliveryId: encodeGlobalID("Delivery", row._id.toHexString()),
          endpointId: encodeGlobalID("Endpoint", row.endpointId),
          status: row.status,
          updatedAt: row.updatedAt.toISOString(),
        };
        // Checkpoint only after publishing. A restart at this boundary can repeat an update.
        token = change._id;
        await checkpoints.updateOne(
          { _id },
          { $set: { resumeToken: token, updatedAt: new Date() } },
          { upsert: true },
        );
      }
    } catch (error) {
      if (signal.aborted) return;
      if (
        !(
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === 286
        )
      )
        throw error;
      console.warn("deliveryUpdated: change history expired, resync required");
      const anchor = { startAtOperationTime: await currentTime(ctx) };
      await checkpoints.updateOne(
        { _id, resumeToken: token },
        { $set: { resumeToken: anchor, updatedAt: new Date() } },
      );
      token = anchor;
      yield {
        kind: "resync",
        deliveryId: null,
        endpointId: null,
        status: null,
        updatedAt: null,
      };
    } finally {
      await stream.close();
    }
  }
}
