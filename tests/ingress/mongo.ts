// Run against a disposable local replica set. This script never starts Docker.
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";
import Fastify from "fastify";
import {
  Binary,
  type Document,
  Long,
  MongoClient,
  MongoServerError,
} from "mongodb";
import { up } from "../../migrations/0001-collections.ts";
import { webhookRoutes } from "../../src/ingress/http.ts";
import { stripe } from "../../src/providers/stripe/index.ts";

const uri = process.env.INGRESS_TEST_MONGO_URI;
if (
  !uri ||
  !/^mongodb:\/\/(?:127\.0\.0\.1|localhost):[0-9]+\/(?:\?replicaSet=[a-zA-Z0-9_-]+(?:&directConnection=true)?)$/.test(
    uri,
  )
)
  throw new Error(
    "Set INGRESS_TEST_MONGO_URI to a disposable loopback replica set with an explicit port.",
  );
const dbName = `ingress_qa_${randomUUID().replaceAll("-", "")}`;
const client = new MongoClient(uri, { serverSelectionTimeoutMS: 3000 });
const app = Fastify();
const defaultApp = Fastify();
const secret = randomBytes(32).toString("hex");
const now = new Date();
const tenantId = "demo-a";
const connectionId = "con_0123456789abcdef";
const path = `/webhooks/${connectionId}`;
const db = client.db(dbName);
const timestamp = Math.floor(now.getTime() / 1000);
const fixture = (index: number) =>
  JSON.stringify({
    id: `evt_${index.toString().padStart(8, "0")}`,
    type: "charge.captured",
    created: timestamp,
    data: {
      object: {
        id: `ch_${index}`,
        payment_intent: `pi_${index}`,
        amount_captured: 193,
        currency: "usd",
      },
    },
  });
function post(
  payload: string,
  stamp = timestamp,
  url = path,
  signBody = payload,
  contentType = "application/json",
) {
  const digest = createHmac("sha256", secret)
    .update(`${stamp}.${signBody}`)
    .digest("hex");
  return app.inject({
    method: "POST",
    url,
    payload,
    headers: {
      "content-type": contentType,
      "stripe-signature": `t=${stamp},v1=${digest}`,
    },
  });
}
let created = false;
try {
  await client.connect();
  assert.ok(
    (await db.admin().command({ hello: 1 })).setName,
    "expected replica set",
  );
  // Claim the random database before cleanup is allowed.
  await db.createCollection("test_owner");
  created = true;
  await up(db);
  await db.collection<Document & { _id: string }>("connections").insertOne({
    _id: connectionId,
    tenantId,
    provider: "stripe",
    status: "active",
    signing: { secretRef: "STRIPE_FIXTURE_SECRET", toleranceSec: 300 },
    createdAt: now,
  });
  const endpoints = db.collection<Document & { _id: string }>("endpoints");
  for (const [i, tenant, status, type] of [
    [1, tenantId, "active", "payment.captured"],
    [2, tenantId, "active", "payment.captured"],
    [3, "demo-b", "active", "payment.captured"],
    [4, tenantId, "paused", "payment.captured"],
    [5, tenantId, "active", "payment.authorized"],
  ] as const) {
    await endpoints.insertOne({
      _id: `end_${String(i).padStart(16, "0")}`,
      tenantId: tenant,
      status,
      disabledReason: null,
      url: "https://example.test/hook",
      version: 1,
      eventTypes: [type],
      secrets: [
        {
          id: "sec1",
          keyVersion: "v1",
          iv: new Binary(randomBytes(12)),
          ciphertext: new Binary(randomBytes(32)),
          tag: new Binary(randomBytes(16)),
          createdAt: now,
          expiresAt: null,
        },
      ],
      createdAt: now,
      updatedAt: now,
    });
  }
  let secretAvailable = true;
  let forceInvalidBatch = false;
  let forcedConflicts = 0;
  let abortProjection = false;
  let probeCalls = 0;
  await app.register(webhookRoutes, {
    db,
    maxBodyBytes: 16384,
    secretFor: () => (secretAvailable ? secret : undefined),
    adapters: [
      {
        ...stripe,
        normalize(input) {
          const payload = Buffer.from(input.body).toString("utf8");
          if (payload.startsWith("[")) {
            const items: unknown[] = JSON.parse(payload);
            return items.flatMap((item) =>
              stripe.normalize({
                ...input,
                body: Buffer.from(JSON.stringify(item)),
              }),
            );
          }
          const events = stripe.normalize(input);
          return forceInvalidBatch
            ? [...events, { ...events[0], externalId: "" }]
            : events;
        },
      },
    ],
    projector: {
      projectPayment: async (session, key) => {
        assert.equal(session.inTransaction(), true);
        if (key.paymentRef === "pi_1000") {
          assert.deepEqual(key, {
            tenantId,
            provider: "stripe",
            paymentRef: "pi_1000",
          });
          probeCalls++;
        }
        if (key.paymentRef === "pi_conflict") {
          forcedConflicts++;
          throw new MongoServerError({
            code: 11000,
            message: "fixture conflict",
            keyPattern: { tenantId: 1, provider: 1, paymentRef: 1 },
          });
        }
        if (key.paymentRef === "pi_shared") {
          await db.collection("payments").updateOne(
            { ...key },
            {
              $setOnInsert: {
                state: "pending",
                currency: null,
                currencyConflict: false,
                capturedMinor: Long.ZERO,
                refundAppliedMinor: Long.ZERO,
                refundAwaitingCaptureMinor: Long.ZERO,
                chargebackAppliedMinor: Long.ZERO,
                netMinor: Long.ZERO,
                captures: [],
                refunds: [],
                disputes: [],
                capturesOmitted: 0,
                refundsOmitted: 0,
                disputesOmitted: 0,
                anomalies: [],
                anomaliesOmitted: 0,
                eventCount: 0,
                projectedEventCount: 0,
                projectionVersion: 1,
                lastEventAt: now,
                stateVersion: 0,
                updatedAt: now,
              },
            },
            { upsert: true, session },
          );
        }
        if (abortProjection) throw new Error("rollback probe");
      },
    },
  });
  assert.equal(
    (await post(fixture(0), timestamp, path, "different")).statusCode,
    401,
  );
  assert.equal((await post(fixture(0), timestamp - 3600)).statusCode, 401);
  assert.equal(
    (await post(fixture(0), timestamp, "/webhooks/con_missing00000000000"))
      .statusCode,
    404,
  );
  assert.equal((await post("{")).statusCode, 400);
  assert.equal((await post("x".repeat(16385))).statusCode, 413);
  assert.equal(
    (await post(fixture(0), timestamp, path, fixture(0), "text/plain"))
      .statusCode,
    415,
  );
  assert.equal(await db.collection("raw_payloads").countDocuments(), 0);
  assert.equal((await post("{}")).statusCode, 422);
  assert.equal(
    await db.collection("raw_payloads").countDocuments({ eventId: null }),
    1,
  );
  abortProjection = true;
  assert.equal((await post(fixture(0))).statusCode, 503);
  assert.equal(await db.collection("events").countDocuments(), 0);
  assert.equal(await db.collection("deliveries").countDocuments(), 0);
  assert.equal(await db.collection("raw_payloads").countDocuments(), 1);
  abortProjection = false;
  const results = await Promise.all(
    Array.from({ length: 300 }, (_, i) => post(fixture(i % 100))),
  );
  const ids = new Map<number, string>();
  const counts = { accepted: 0, duplicate: 0 };
  for (const [i, response] of results.entries()) {
    assert.equal(response.statusCode, 200, response.body);
    const { eventId, status } = response.json();
    assert.match(eventId, /^[0-9a-f]{24}$/);
    if (ids.has(i % 100)) assert.equal(ids.get(i % 100), eventId);
    ids.set(i % 100, eventId);
    assert.ok(status === "accepted" || status === "duplicate");
    counts[status as keyof typeof counts]++;
  }
  assert.deepEqual(counts, { accepted: 100, duplicate: 200 });
  assert.equal(await db.collection("events").countDocuments(), 100);
  assert.equal(
    await db
      .collection("raw_payloads")
      .countDocuments({ eventId: { $ne: null } }),
    100,
  );
  assert.equal(await db.collection("deliveries").countDocuments(), 200);
  assert.equal(
    await db.collection("deliveries").countDocuments({
      endpointId: { $nin: ["end_0000000000000001", "end_0000000000000002"] },
    }),
    0,
  );
  const unsupported = await post(
    fixture(101).replace("charge.captured", "customer.created"),
  );
  assert.equal(unsupported.json().effect, "none");
  assert.equal(await db.collection("deliveries").countDocuments(), 200);
  assert.equal((await post(fixture(1000))).json().status, "accepted");
  assert.equal(probeCalls, 1);
  assert.equal((await post(fixture(1000))).json().status, "duplicate");
  assert.equal(probeCalls, 1);
  let verificationFinished = false;
  await defaultApp.register(webhookRoutes, {
    adapters: [
      {
        ...stripe,
        async verify(input) {
          await nextTurn();
          await stripe.verify(input);
          verificationFinished = true;
        },
        normalize(input) {
          assert.ok(
            verificationFinished,
            "verification must finish before normalization",
          );
          return stripe.normalize(input);
        },
      },
    ],
    db,
    maxBodyBytes: 16384,
    secretFor: () => secret,
  });
  const payload = fixture(1001);
  const digest = createHmac("sha256", secret)
    .update(`${timestamp}.${payload}`)
    .digest("hex");
  const defaultResponse = await defaultApp.inject({
    method: "POST",
    url: path,
    payload,
    headers: {
      "content-type": "application/json",
      "stripe-signature": `t=${timestamp},v1=${digest}`,
    },
  });
  assert.equal(defaultResponse.json().status, "accepted");
  const priorRawCount = await db.collection("raw_payloads").countDocuments();
  const refused = await defaultApp.inject({
    method: "POST",
    url: path,
    payload: fixture(1002),
    headers: { "content-type": "application/json" },
  });
  assert.equal(refused.statusCode, 401);
  assert.equal(
    await db
      .collection("events")
      .countDocuments({ externalId: "evt_00001002" }),
    0,
  );
  assert.equal(
    await db.collection("raw_payloads").countDocuments(),
    priorRawCount,
  );
  assert.equal(await db.collection("payments").countDocuments(), 0);
  const connections = db.collection<Document & { _id: string }>("connections");
  const missing = await post(
    fixture(1002),
    timestamp,
    "/webhooks/con_missing00000000000",
  );
  await connections.updateOne(
    { _id: connectionId },
    { $set: { status: "disabled" } },
  );
  const disabled = await post(fixture(1002));
  assert.equal(disabled.statusCode, 404);
  assert.equal(disabled.body, missing.body);
  await connections.updateOne(
    { _id: connectionId },
    { $set: { status: "active" } },
  );
  secretAvailable = false;
  assert.equal((await post(fixture(1002))).statusCode, 503);
  secretAvailable = true;
  const future = JSON.parse(fixture(1002));
  future.created = Math.floor(Date.now() / 1000) + 360;
  assert.equal((await post(JSON.stringify(future))).statusCode, 422);
  const malformed = await app.inject({
    method: "POST",
    url: path,
    payload: "{}",
    headers: {
      "content-type": "application/json",
      "content-length": "3",
    },
  });
  assert.equal(malformed.statusCode, 400);
  assert.equal(malformed.json().error, "invalid_request");
  const charset = "application/json; charset=utf-8";
  const charsetResult = await post(
    fixture(1002),
    timestamp,
    path,
    fixture(1002),
    charset,
  );
  assert.equal(charsetResult.statusCode, 200);
  const charsetEvent = await db
    .collection("events")
    .findOne({ externalId: "evt_00001002" });
  assert.ok(charsetEvent);
  assert.equal(
    (await db.collection("raw_payloads").findOne({ eventId: charsetEvent._id }))
      ?.contentType,
    charset,
  );
  const snapshot = () =>
    Promise.all(
      ["events", "raw_payloads", "deliveries", "payments"].map((name) =>
        db.collection(name).countDocuments(),
      ),
    );
  const priorBatch = await snapshot();
  forceInvalidBatch = true;
  const badBatch = await post(fixture(1003));
  assert.equal(badBatch.statusCode, 422);
  assert.equal(badBatch.json().error, "invalid_payload");
  assert.deepEqual(await snapshot(), [
    priorBatch[0],
    priorBatch[1] + 1,
    priorBatch[2],
    priorBatch[3],
  ]);
  assert.ok(
    await db
      .collection("raw_payloads")
      .findOne({ eventId: null, body: new Binary(Buffer.from(fixture(1003))) }),
  );
  forceInvalidBatch = false;
  async function postBatch(items: string[]) {
    const response = await post(`[${items.join(",")}]`);
    assert.equal(response.statusCode, 200, response.body);
    const result: { receipts: { status: string; eventId: string }[] } =
      response.json();
    assert.equal(result.receipts.length, items.length);
    return result.receipts;
  }
  const mixed = [fixture(4001), fixture(0), fixture(4002)];
  const beforeMixed = await snapshot();
  const mixedReceipts = await postBatch(mixed);
  assert.deepEqual(
    mixedReceipts.map((item) => item.status),
    ["accepted", "duplicate", "accepted"],
  );
  assert.equal(mixedReceipts[1].eventId, ids.get(0));
  for (const [position, index] of [
    [0, 4001],
    [2, 4002],
  ]) {
    const event = await db.collection("events").findOne({
      externalId: JSON.parse(fixture(index)).id,
    });
    assert.ok(event);
    assert.equal(mixedReceipts[position].eventId, event._id.toHexString());
    assert.equal(
      await db
        .collection("raw_payloads")
        .countDocuments({ eventId: event._id }),
      1,
    );
    assert.equal(
      await db.collection("deliveries").countDocuments({ eventId: event._id }),
      2,
    );
  }
  const afterMixed = await snapshot();
  assert.deepEqual(afterMixed, [
    beforeMixed[0] + 2,
    beforeMixed[1] + 2,
    beforeMixed[2] + 4,
    beforeMixed[3],
  ]);
  assert.deepEqual(
    await postBatch(mixed),
    mixedReceipts.map(({ eventId }) => ({ eventId, status: "duplicate" })),
  );
  assert.deepEqual(await snapshot(), afterMixed);

  const first = fixture(4003);
  const changed = JSON.parse(first);
  changed.data.object.amount_captured = 999;
  const repeated = [first, JSON.stringify(changed)];
  const [accepted, duplicate] = await postBatch(repeated);
  assert.equal(accepted.status, "accepted");
  assert.deepEqual(duplicate, {
    status: "duplicate",
    eventId: accepted.eventId,
  });
  const saved = await db
    .collection("events")
    .findOne({ externalId: changed.id });
  assert.ok(saved);
  assert.equal(saved._id.toHexString(), accepted.eventId);
  assert.equal(saved.data.amountMinor.toString(), "193");
  const afterRepeated = await snapshot();
  assert.deepEqual(afterRepeated, [
    afterMixed[0] + 1,
    afterMixed[1] + 1,
    afterMixed[2] + 2,
    afterMixed[3],
  ]);
  assert.deepEqual(await postBatch(repeated), [duplicate, duplicate]);
  assert.deepEqual(await snapshot(), afterRepeated);
  const before = await snapshot();
  const conflict = await post(fixture(2000).replace("pi_2000", "pi_conflict"));
  assert.equal(conflict.statusCode, 503);
  assert.equal(conflict.json().error, "retry_later");
  assert.equal(forcedConflicts, 5);
  assert.deepEqual(await snapshot(), before);
  const concurrent = await Promise.all(
    Array.from({ length: 50 }, (_, i) => {
      const index = i + 3000;
      return post(fixture(index).replace(`pi_${index}`, "pi_shared"));
    }),
  );
  for (const response of concurrent) {
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().status, "accepted");
  }
  assert.deepEqual(await snapshot(), [
    before[0] + 50,
    before[1] + 50,
    before[2] + 100,
    before[3] + 1,
  ]);
  console.log(
    JSON.stringify({
      ...counts,
      eventsBeforeAuditOnly: 100,
      deliveries: 200,
      sampleEventId: ids.get(0),
      sampleDeliveryIds: (
        await db.collection("deliveries").find({}).limit(2).toArray()
      ).map((row) => row._id),
    }),
  );
} finally {
  await defaultApp.close();
  await app.close();
  try {
    if (created) await db.dropDatabase();
  } finally {
    await client.close();
  }
}
