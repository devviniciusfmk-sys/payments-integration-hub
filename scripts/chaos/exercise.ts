import { setTimeout as sleep } from "node:timers/promises";
import type { Db, ObjectId } from "mongodb";
import { loadConfig } from "../../src/config.ts";
import { createMongoClient } from "../../src/db/client.ts";
import { ensureFixtureTarget } from "../seed-abe.ts";
import { verifyCollectedEvidence } from "./collect-totals.ts";
import { emitEvents, eventId } from "./emitter.ts";

const env = process.env;
const [step, runId, ...args] = process.argv.slice(2);
const tenantId = "demo-tenant";
const endpointId = "end_hubfixture00000001";

function eventRange(from: number, to: number) {
  return Array.from({ length: to - from }, (_, i) => eventId(runId, from + i));
}

function loadEvents(db: Db, from: number, to: number) {
  return db
    .collection<{ _id: ObjectId; externalId: string }>("events")
    .find(
      {
        tenantId,
        provider: "stripe",
        externalId: { $in: eventRange(from, to) },
      },
      { projection: { externalId: 1 } },
    )
    .limit(1001)
    .toArray();
}

async function waitForDeliveries(
  db: Db,
  from: number,
  to: number,
  count: number,
) {
  const events = await loadEvents(db, from, to);
  if (events.length !== to - from)
    throw new Error("accepted events missing from MongoDB");
  const match = {
    tenantId,
    endpointId,
    eventId: { $in: events.map((event) => event._id) },
  };
  const deliveries = db.collection("deliveries");
  const deadline = performance.now() + 180_000;
  while (performance.now() < deadline) {
    if (
      await deliveries.countDocuments({
        ...match,
        status: { $in: ["DEAD", "CANCELLED"] },
      })
    )
      throw new Error("a chaos delivery exhausted retries");
    if (
      (await deliveries.countDocuments({ ...match, status: "SUCCEEDED" })) >=
      count
    )
      return;
    await sleep(500);
  }
  throw new Error("timed out waiting for successful deliveries");
}

async function verify(
  db: Db,
  budget: { maxAttempts: number; deliveryTimeoutMs: number },
) {
  const input = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 2_000_000) throw new Error("receipt input too large");
    input.push(chunk);
  }
  const { receipts, observations } = JSON.parse(
    Buffer.concat(input).toString(),
  );
  const sha: unknown = observations?.sha;
  if (
    typeof sha !== "string" ||
    !/^[a-f0-9]{40}$/.test(sha) ||
    env.CHAOS_SHA !== sha
  )
    throw new Error("invalid evidence checkout");
  const events = await loadEvents(db, 0, 1000);
  const externalIds = new Map(
    events.map((event) => [event._id.toHexString(), event.externalId]),
  );
  const deliveries = await db
    .collection<{
      _id: ObjectId;
      eventId: ObjectId;
      endpointId: string;
      status: string;
      leaseToken: number;
    }>("deliveries")
    .find(
      { tenantId, eventId: { $in: events.map((event) => event._id) } },
      {
        projection: { eventId: 1, endpointId: 1, status: 1, leaseToken: 1 },
      },
    )
    .limit(1001)
    .toArray();
  const attempts = await db
    .collection<{
      deliveryId: ObjectId;
      attemptNo: number;
      outcome: string;
      startedAt: Date;
      finishedAt: Date;
    }>("delivery_attempts")
    .find(
      {
        tenantId,
        deliveryId: { $in: deliveries.map((delivery) => delivery._id) },
      },
      {
        projection: {
          deliveryId: 1,
          attemptNo: 1,
          outcome: 1,
          startedAt: 1,
          finishedAt: 1,
        },
      },
    )
    .sort({ attemptNo: 1, _id: 1 })
    .limit(10001)
    .toArray();
  const report = {
    sha,
    runId,
    events: events.map((event) => event.externalId),
    deliveries: deliveries.map((delivery) => ({
      eventId: externalIds.get(delivery.eventId.toHexString()),
      endpointId: delivery.endpointId,
      webhookId: `msg_${delivery._id.toHexString()}`,
      status: delivery.status,
      leaseToken: delivery.leaseToken,
    })),
    receipts: receipts.map((receipt: { id: string; receivedAt: string }) => ({
      endpointId,
      webhookId: receipt.id,
      receivedAt: receipt.receivedAt,
    })),
    attempts: attempts.map((attempt) => ({
      webhookId: `msg_${attempt.deliveryId.toHexString()}`,
      attemptNo: attempt.attemptNo,
      outcome: attempt.outcome,
      startedAt: attempt.startedAt.toISOString(),
      finishedAt: attempt.finishedAt.toISOString(),
    })),
  };
  const summary = await verifyCollectedEvidence(
    db,
    env,
    runId,
    sha,
    [endpointId],
    report,
    { ...observations, ...budget },
  );
  console.log(JSON.stringify({ report, summary, budget }));
}

async function main() {
  ensureFixtureTarget(env);
  if (
    !/^[a-f0-9]{24}$/.test(runId) ||
    env.COMPOSE_PROJECT_NAME !== `hubchaos-${runId}`
  )
    throw new Error("invalid exercise run");
  const [from, to, count] = args.map(Number);
  const secret = env.STRIPE_FIXTURE_SECRET ?? "";
  if (step === "emit" && args.length === 2) {
    await emitEvents({ runId, secret, from, to, request: fetch, sleep });
    return;
  }
  if (step === "probe" && args.length === 1) {
    // Keep a signed request in the outage window. Reuse its event ID on recovery.
    let unavailable = false;
    try {
      await emitEvents({
        runId,
        secret,
        from,
        to: from + 1,
        sleep,
        maxRetries: 0,
        async request(url, options) {
          try {
            const response = await fetch(url, {
              ...options,
              signal: AbortSignal.timeout(1500),
            });
            unavailable = response.status === 503;
            return response;
          } catch (error) {
            unavailable =
              error instanceof DOMException && error.name === "TimeoutError";
            throw error;
          }
        },
      });
    } catch (error) {
      if (unavailable) return;
      throw error;
    }
    throw new Error("MongoDB outage probe was accepted");
  }

  const config = loadConfig();
  const client = createMongoClient(config.mongodbUri);
  try {
    await client.connect();
    const db = client.db(config.mongodbDb);
    if (step === "wait" && args.length === 3) {
      await waitForDeliveries(db, from, to, count);
    } else if (step === "verify" && !args.length) {
      await verify(db, {
        maxAttempts: config.maxAttempts,
        deliveryTimeoutMs: config.deliveryTimeoutMs,
      });
    } else {
      throw new Error("unknown exercise operation");
    }
  } finally {
    await client.close();
  }
}

try {
  await main();
} catch (error) {
  console.error(
    `Chaos ${step} failed: ${error instanceof Error && error.name !== "ZodError" ? error.message : "invalid evidence"}`,
  );
  process.exitCode = 1;
}
