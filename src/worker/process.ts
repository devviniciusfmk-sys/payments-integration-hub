import type { Db } from "mongodb";
import type { Config } from "../config.ts";
import { optionalSpan, type Telemetry, validCarrier } from "../telemetry.ts";
import {
  type Completion,
  circuitUntil,
  claim,
  finish,
  type Job,
} from "./queue.ts";
import { type Endpoint, signedHeaders } from "./secrets.ts";
import { send } from "./transport.ts";

type WorkerConfig = Pick<
  Config,
  | "leaseMs"
  | "maxAttempts"
  | "backoffBaseMs"
  | "backoffMaxMs"
  | "allowPrivateDestinations"
  | "deliveryTimeoutMs"
  | "encryptionKeys"
  | "encryptionActiveKey"
>;

async function deliver(
  db: Db,
  job: Job,
  cfg: WorkerConfig,
  now: Date,
  traceparent?: string,
): Promise<Completion> {
  const ep = await db
    .collection<Endpoint>("endpoints")
    .findOne({ _id: job.endpointId, tenantId: job.tenantId });
  if (!ep || ep.status === "disabled") return { kind: "disabled" };
  if (ep.status === "paused") return { kind: "paused" };
  const until = await circuitUntil(db, job, now);
  if (until) return { kind: "circuit_open", until };
  const event = await db.collection("events").findOne(
    { _id: job.eventId, tenantId: job.tenantId },
    {
      promoteLongs: false,
      projection: {
        provider: 1,
        externalId: 1,
        type: 1,
        occurredAt: 1,
        paymentRef: 1,
        data: 1,
      },
    },
  );
  if (!event) return { kind: "disabled" };
  const body = JSON.stringify({
    ...event,
    data: event.data && {
      ...event.data,
      amountMinor: event.data.amountMinor?.toString() ?? null,
    },
  });
  let headers: Record<string, string>;
  try {
    headers = signedHeaders(cfg, ep, `msg_${job._id.toHexString()}`, body, now);
  } catch {
    return { kind: "signing_unavailable" };
  }
  if (
    cfg.allowPrivateDestinations &&
    ep.url === "http://fake-receiver:8080/webhook" &&
    validCarrier(traceparent)
  )
    headers.traceparent = traceparent;
  return {
    kind: "reply",
    reply: await send(
      ep.url,
      headers,
      body,
      cfg.allowPrivateDestinations,
      cfg.deliveryTimeoutMs,
    ),
  };
}

async function startDeliverySpan(db: Db, job: Job, telemetry: Telemetry) {
  try {
    const context = await db
      .collection("event_traces")
      .findOne(
        { _id: job.eventId, tenantId: job.tenantId },
        { projection: { traceparent: 1 }, timeoutMS: 250 },
      );
    if (validCarrier(context?.traceparent))
      return optionalSpan(() =>
        telemetry.start("delivery", context.traceparent, job.attemptCount + 1),
      );
  } catch {
    /* The job still runs if its trace context is unavailable. */
  }
  return undefined;
}

export async function workOnce(
  db: Db,
  worker: string,
  cfg: WorkerConfig,
  observer?: Telemetry | ((durationMs: number) => void),
  deliveryTelemetry?: Telemetry,
) {
  const observeClaimMs = typeof observer === "function" ? observer : undefined;
  const telemetry = typeof observer === "object" ? observer : deliveryTelemetry;
  const claimStartedAt = observeClaimMs ? performance.now() : 0;
  const job = await claim(db, worker, cfg.leaseMs);
  if (!job) return "idle";
  observeClaimMs?.(performance.now() - claimStartedAt);
  return processClaim(db, job, cfg, telemetry);
}

export async function processClaim(
  db: Db,
  job: Job,
  cfg: WorkerConfig,
  telemetry?: Telemetry,
) {
  const startedAt = new Date();
  const span = telemetry && (await startDeliverySpan(db, job, telemetry));
  try {
    const result = await deliver(db, job, cfg, startedAt, span?.traceparent);
    if (!(await finish(db, job, cfg, result, startedAt))) {
      span?.end("lost_lease");
      return "lost_lease";
    }
    span?.end(result.kind === "reply" ? result.reply.outcome : result.kind);
    return result.kind === "signing_unavailable" ? result.kind : "completed";
  } catch (error) {
    span?.end("error");
    throw error;
  }
}
