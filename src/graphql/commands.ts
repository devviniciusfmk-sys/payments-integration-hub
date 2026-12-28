import { createHash } from "node:crypto";
import { type ClientSession, MongoServerError } from "mongodb";
import { badInput } from "./pagination.ts";
import type { ReadContext } from "./read-store.ts";

type Command =
  "createEndpoint" | "rotateEndpointSecret" | "retryDelivery" | "replayEvents";
export type Conflict = { __typename: "IdempotencyKeyConflict" };
export type Missing = { __typename: "EndpointNotFound" };

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => [key, canonical(item)]),
  );
}

// Store the public receipt in the transaction. Only the winning request sees a new secret.
export async function once<T extends { __typename: string }>(
  ctx: ReadContext,
  operation: Command,
  args: { idempotencyKey: string },
  execute: (session: ClientSession) => Promise<T>,
  preflight?: () => Promise<T | null>,
): Promise<T | Conflict> {
  const key = args.idempotencyKey;
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(key))
    throw badInput("Invalid idempotency key");
  const requestHash = createHash("sha256")
    .update(JSON.stringify(canonical(args)))
    .digest("hex");
  const scope = { tenantId: ctx.tenantId, operation, key };
  const receipts = ctx.db.collection<{
    tenantId: string;
    operation: Command;
    key: string;
    requestHash: string;
    createdAt: Date;
    response: T;
  }>("idempotency_keys");
  const conflict: Conflict = { __typename: "IdempotencyKeyConflict" };
  const expiresBefore = new Date(
    Date.now() - ctx.writes.idempotencyTtlHours * 3600000,
  );
  const read = (record: { requestHash: string; response: T }) =>
    record.requestHash === requestHash ? record.response : conflict;
  // Resolve destinations once, outside MongoDB's transaction retry loop.
  if (preflight) {
    const saved = await receipts.findOne({
      ...scope,
      createdAt: { $gt: expiresBefore },
    });
    if (saved) return read(saved);
  }
  const rejected = await preflight?.();
  try {
    return await ctx.db.client.withSession((session) =>
      session.withTransaction(
        async () => {
          const previous = await receipts.findOne(scope, { session });
          if (previous && previous.createdAt > expiresBefore)
            return read(previous);
          const result = rejected ?? (await execute(session));
          const response =
            "secret" in result ? { ...result, secret: null } : result;
          const record = {
            ...scope,
            requestHash,
            response,
            createdAt: new Date(),
          };
          if (previous)
            await receipts.replaceOne({ _id: previous._id, ...scope }, record, {
              session,
            });
          else await receipts.insertOne(record, { session });
          return result;
        },
        { readConcern: { level: "snapshot" } },
      ),
    );
  } catch (error) {
    // A simultaneous first request may have committed the unique key while we ran.
    if (!(error instanceof MongoServerError && error.code === 11000))
      throw error;
    const winner = await receipts.findOne(scope);
    if (!winner || winner.createdAt <= expiresBefore) throw error;
    return read(winner);
  }
}
