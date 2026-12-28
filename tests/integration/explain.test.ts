import { Int32, Long, type MongoClient, ObjectId } from "mongodb";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { up } from "../../migrations/0001-collections.ts";
import { up as up500 } from "../../migrations/0500-by-payment-k.ts";
import { createMongoClient } from "../../src/db/client.ts";
import { canonicalEventSort } from "../../src/db/payments.ts";

const mongoUri = process.env.MONGODB_URI;

function collectStages(node: unknown, stages: string[] = []): string[] {
  if (!node || typeof node !== "object") {
    return stages;
  }
  const record = node as Record<string, unknown>;
  if (typeof record.stage === "string") {
    stages.push(record.stage);
  }
  for (const child of Object.values(record)) {
    if (Array.isArray(child)) {
      for (const item of child) {
        collectStages(item, stages);
      }
    } else if (child && typeof child === "object") {
      collectStages(child, stages);
    }
  }
  return stages;
}

describe.skipIf(!mongoUri)("events by_payment explain (real rs0)", () => {
  let client: MongoClient;
  const dbName = `hub_exp_${Date.now()}`;

  beforeAll(async () => {
    if (!mongoUri) {
      throw new Error("MONGODB_URI missing");
    }
    client = createMongoClient(mongoUri);
    await client.connect();
    const db = client.db(dbName);
    await up(db);
    await up500(db);
    await db.collection("events").insertOne({
      tenantId: "demo-tenant",
      connectionId: `con_${"a".repeat(16)}`,
      provider: "adyen",
      externalId: "exp_1",
      type: "payment.captured",
      providerType: "CAPTURE",
      typeRank: new Int32(21),
      occurredAt: new Date("2026-12-26T12:00:00Z"),
      receivedAt: new Date("2026-12-26T12:00:01Z"),
      paymentRef: "pay_explain",
      data: {
        amountMinor: Long.fromNumber(1000),
        currency: "BRL",
        captureRef: "c1",
      },
      rawPayloadId: new ObjectId(),
    });
  });

  afterAll(async () => {
    await client
      ?.db(dbName)
      .dropDatabase()
      .catch(() => undefined);
    await client?.close();
  });

  test("by_payment_k serves canonical K sort (with connectionId) and limit(201) via IXSCAN and no SORT", async () => {
    const explanation = await client
      .db(dbName)
      .collection("events")
      .find({
        tenantId: "demo-tenant",
        provider: "adyen",
        paymentRef: "pay_explain",
        type: { $ne: "provider.unsupported" },
      })
      .sort(canonicalEventSort)
      .limit(201)
      .explain("executionStats");

    const plan = (explanation as { queryPlanner?: { winningPlan?: unknown } })
      .queryPlanner?.winningPlan;
    const stages = collectStages(plan);
    expect(stages).toContain("IXSCAN");
    expect(stages).not.toContain("COLLSCAN");
    expect(stages).not.toContain("SORT");
    expect(JSON.stringify(plan)).toContain("by_payment_k");
  });
});
