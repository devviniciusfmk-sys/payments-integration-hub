import type { Db, ObjectId } from "mongodb";
import {
  attemptedOutcomes,
  circuitIndex,
} from "../../migrations/0002-circuit-history.ts";
import type { Config } from "../config.ts";
import { decision, type Reply } from "./policy.ts";
import type { Endpoint } from "./secrets.ts";

export type Job = {
  _id: ObjectId;
  tenantId: string;
  endpointId: string;
  eventId: ObjectId;
  lockedBy: string;
  leaseToken: number;
  attemptCount: number;
};
export function dueFilter(
  status: "PENDING" | "IN_FLIGHT",
  field: "lockedUntil" | "nextAttemptAt",
  cutoff: Date,
) {
  return {
    status,
    [field]: { $lte: cutoff },
    $expr: { $lte: [`$${field}`, "$$NOW"] },
  };
}

export async function claim(
  db: Db,
  worker: string,
  leaseMs: number,
  saturated: string[] = [],
) {
  const jobs = db.collection<Job>("deliveries");
  // A literal server timestamp bounds the index scan even when $$NOW is not folded.
  const { localTime } = await db.command({ hello: 1 });
  if (!(localTime instanceof Date)) throw new Error("Server clock unavailable");
  for (const [status, field] of [
    ["IN_FLIGHT", "lockedUntil"],
    ["PENDING", "nextAttemptAt"],
  ] as const) {
    const job = await jobs.findOneAndUpdate(
      {
        ...dueFilter(status, field, localTime),
        ...(saturated.length ? { endpointId: { $nin: saturated } } : {}),
      },
      [
        {
          $set: {
            status: "IN_FLIGHT",
            lockedBy: { $literal: worker },
            lockedUntil: { $add: ["$$NOW", leaseMs] },
            leaseToken: { $add: ["$leaseToken", 1] },
            updatedAt: "$$NOW",
          },
        },
      ],
      {
        sort: { [field]: 1 },
        hint: { status: 1, [field]: 1 },
        returnDocument: "after",
      },
    );
    if (job) return job;
  }
  return null;
}

function fence(job: Job) {
  return {
    _id: job._id,
    tenantId: job.tenantId,
    status: "IN_FLIGHT",
    lockedBy: job.lockedBy,
    leaseToken: job.leaseToken,
    $expr: { $gt: ["$lockedUntil", "$$NOW"] },
  };
}

export function circuitHistory(
  db: Db,
  job: Pick<Job, "endpointId" | "tenantId">,
) {
  return db
    .collection("delivery_attempts")
    .find(
      {
        tenantId: job.tenantId,
        endpointId: job.endpointId,
        outcome: { $in: attemptedOutcomes },
      },
      { projection: { outcome: 1, finishedAt: 1 } },
    )
    .sort({ finishedAt: -1, _id: -1 })
    .hint(circuitIndex)
    .limit(5);
}

export async function circuitUntil(db: Db, job: Job, now: Date) {
  const recent = await circuitHistory(db, job).toArray();
  if (recent.length < 5 || recent.some((r) => r.outcome === "success"))
    return null;
  const until = new Date(recent[0].finishedAt.getTime() + 60000);
  return until > now ? until : null;
}

export type Completion =
  | { kind: "reply"; reply: Reply }
  | { kind: "paused" | "disabled" | "signing_unavailable" }
  | { kind: "circuit_open"; until: Date };

export async function finish(
  db: Db,
  job: Job,
  cfg: Pick<Config, "maxAttempts" | "backoffBaseMs" | "backoffMaxMs">,
  result: Completion,
  startedAt: Date,
) {
  return db.client.withSession((session) =>
    session.withTransaction(async () => {
      const now = new Date();
      let status = "PENDING",
        nextAttemptAt = now;
      const attempted = result.kind === "reply";
      let lastError: {
        kind: string;
        httpStatus: number | null;
        message: string;
      } | null = null;
      if (result.kind === "reply") {
        const d = decision(
          result.reply,
          job.attemptCount + 1,
          cfg,
          now.getTime(),
        );
        status = d.status;
        nextAttemptAt = new Date(now.getTime() + d.delay);
        if (result.reply.outcome !== "success")
          lastError = {
            kind: result.reply.outcome,
            httpStatus: result.reply.httpStatus,
            message: result.reply.outcome,
          };
      } else if (result.kind === "disabled") {
        status = "CANCELLED";
      } else if (
        result.kind === "paused" ||
        result.kind === "signing_unavailable"
      ) {
        nextAttemptAt = new Date(now.getTime() + 60000);
      } else if (result.kind === "circuit_open") {
        nextAttemptAt = result.until;
        lastError = {
          kind: "circuit_open",
          httpStatus: null,
          message: "circuit_open",
        };
      }
      const jobs = db.collection("deliveries");
      const write = await jobs.updateOne(
        fence(job),
        {
          $set: {
            status,
            nextAttemptAt,
            ...(result.kind === "signing_unavailable" ? {} : { lastError }),
            lockedBy: null,
            lockedUntil: null,
            updatedAt: now,
          },
          $inc: { attemptCount: attempted ? 1 : 0 },
        },
        { session },
      );
      if (!write.matchedCount) return false;
      if (result.kind === "reply" || result.kind === "circuit_open") {
        await db.collection("delivery_attempts").insertOne(
          {
            tenantId: job.tenantId,
            deliveryId: job._id,
            endpointId: job.endpointId,
            attemptNo: job.leaseToken,
            startedAt,
            finishedAt: now,
            outcome:
              result.kind === "reply" ? result.reply.outcome : "circuit_open",
            httpStatus:
              result.kind === "reply" ? result.reply.httpStatus : null,
            durationMs: Math.max(0, now.getTime() - startedAt.getTime()),
            responseSnippet:
              result.kind === "reply"
                ? (result.reply.responseSnippet ?? "")
                : "",
          },
          { session },
        );
      }
      if (result.kind === "reply" && result.reply.outcome === "gone") {
        await db.collection<Endpoint>("endpoints").updateOne(
          { _id: job.endpointId, tenantId: job.tenantId },
          {
            $set: {
              status: "disabled",
              disabledReason: "410 Gone",
              updatedAt: now,
            },
            $inc: { version: 1 },
          },
          { session },
        );
        await jobs.updateMany(
          {
            tenantId: job.tenantId,
            endpointId: job.endpointId,
            status: { $in: ["PENDING", "IN_FLIGHT"] },
          },
          {
            $set: {
              status: "CANCELLED",
              lockedBy: null,
              lockedUntil: null,
              updatedAt: now,
            },
          },
          { session },
        );
      }
      return true;
    }),
  );
}
