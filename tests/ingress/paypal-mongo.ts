// Only the Mongo operator runs this. No HTTP socket or provider calls.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import Fastify from "fastify";
import { Binary, type Document, MongoClient } from "mongodb";
import { applyMigration, workerMigrationsReady } from "../../src/db/migrate.ts";
import { createMongoPaymentProjector } from "../../src/db/payments.ts";
import { webhookRoutes } from "../../src/ingress/http.ts";
import { loadPayPalIngress } from "../../src/ingress/paypal.ts";
import { paypalFixture } from "./paypal-fixture.ts";

const target = process.env.INGRESS_TEST_MONGO_URI;
if (
  !target ||
  !/^mongodb:\/\/(?:127\.0\.0\.1|localhost):[0-9]+\/\?replicaSet=rs0(?:&directConnection=true)?$/.test(
    target,
  )
)
  throw new Error(
    "Expected a disposable loopback replica set with explicit port",
  );
const uri = target.includes("&") ? target : target + "&directConnection=true";
const database = "pp_" + randomUUID().replaceAll("-", "");
const client = new MongoClient(uri, {
  monitorCommands: true,
  serverSelectionTimeoutMS: 3000,
});
const db = client.db(database);
const app = Fastify();
const { connection, env, profile, signed, now } = paypalFixture();
const lateId = "con_paypal0000000002";
const lateRef = "PAYPAL_FIXTURE_LATE";
env[lateRef] = JSON.stringify({
  ...profile,
  connectionId: lateId,
  webhookId: "WH-LATE",
});
const writes: string[] = [];
let commits = 0;
const names = ["events", "raw_payloads", "deliveries", "payments"];

async function snapshot() {
  return Promise.all(
    names.map(async (name) => {
      const rows = await db.collection(name).find().sort({ _id: 1 }).toArray();
      return {
        count: rows.length,
        digest: createHash("sha256").update(JSON.stringify(rows)).digest("hex"),
      };
    }),
  );
}

async function prepare() {
  await client.connect();
  assert.equal((await db.admin().command({ hello: 1 })).setName, "rs0");
  assert.equal((await db.listCollections().toArray()).length, 0);
  await db.createCollection("test_owner");
  assert.equal(
    await applyMigration({ MONGODB_URI: uri, MONGODB_DB: database }),
    0,
  );
  assert.equal(await workerMigrationsReady(db, 24), true);
  await db.collection<Document & { _id: string }>("connections").insertMany([
    { ...connection, createdAt: now },
    {
      ...connection,
      _id: lateId,
      status: "disabled",
      signing: { ...connection.signing, secretRef: lateRef },
      createdAt: now,
    },
  ]);
  await db.collection<Document & { _id: string }>("endpoints").insertOne({
    _id: "end_paypal0000000001",
    tenantId: connection.tenantId,
    url: "http://127.0.0.1/unused",
    status: "active",
    disabledReason: null,
    version: 1,
    eventTypes: ["payment.captured"],
    secrets: [
      {
        id: "local",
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
  client.on("commandStarted", (event) => {
    if (
      ["insert", "update", "delete", "findAndModify", "bulkWrite"].includes(
        event.commandName,
      )
    )
      writes.push(event.commandName);
  });
  client.on("commandSucceeded", (event) => {
    if (event.commandName === "commitTransaction") commits++;
  });
  await assert.rejects(
    loadPayPalIngress(db, {}),
    /Invalid local PayPal configuration/,
  );
  const paypal = await loadPayPalIngress(db, env);
  await app.register(webhookRoutes, {
    db,
    maxBodyBytes: 16384,
    adapters: [paypal.adapter],
    secretFor: paypal.secretFor,
    projector: createMongoPaymentProjector(db),
  });
}

function post(request: ReturnType<typeof signed>, id = connection._id) {
  return app.inject({
    method: "POST",
    url: "/webhooks/" + id,
    headers: request.headers,
    payload: request.body,
  });
}

async function exercise() {
  const valid = signed();
  const before = await snapshot();
  stage = "unavailable-binding";
  const ref = connection.signing.secretRef;
  const configured = env[ref];
  await app.ready();
  delete env[ref];
  try {
    const missing = await post(valid);
    assert.equal(missing.statusCode, 404);
    assert.deepEqual(missing.json(), { error: "connection_not_found" });
    assert.deepEqual(writes, []);
    assert.equal(commits, 0);
    assert.deepEqual(await snapshot(), before);
  } finally {
    env[ref] = configured;
  }
  console.log(
    "PayPal X.509 binding unavailable after startup: 404, zero writes, zero commits",
  );
  stage = "rejections";
  for (const rejected of [
    { ...valid, body: Buffer.concat([valid.body, Buffer.from(" ")]) },
    {
      ...valid,
      headers: {
        ...valid.headers,
        "paypal-cert-url": profile.certUrl + "-other",
      },
    },
    { ...valid, headers: { ...valid.headers, "paypal-transmission-sig": "" } },
    signed(0, "WH-UNRELATED"),
    signed(-3600000),
  ]) {
    assert.equal((await post(rejected)).statusCode, 401);
  }
  assert.deepEqual(writes, []);
  assert.equal(commits, 0);
  assert.deepEqual(await snapshot(), before);
  console.log(
    "PayPal invalid body signature, pin, headers, webhook ID and age: 401, zero writes",
  );

  stage = "activation-after-startup";
  const activation = await db
    .collection<Document & { _id: string }>("connections")
    .updateOne(
      { _id: lateId, status: "disabled" },
      { $set: { status: "active" } },
    );
  assert.equal(activation.modifiedCount, 1);
  const writesAfterActivation = [...writes];
  const late = await post(signed(0, "WH-LATE"), lateId);
  assert.equal(late.statusCode, 404);
  assert.deepEqual(late.json(), { error: "connection_not_found" });
  assert.deepEqual(writes, writesAfterActivation);
  assert.equal(commits, 0);
  assert.deepEqual(await snapshot(), before);

  stage = "accept";
  const response = await post(valid);
  assert.equal(response.statusCode, 200);
  assert.equal(commits, 1);
  const event = await db.collection("events").findOne({
    connectionId: connection._id,
    tenantId: connection.tenantId,
    provider: "paypal",
    externalId: "WH-FIXTURE-001",
  });
  assert.ok(event);
  const eventId = event._id.toHexString();
  assert.deepEqual(response.json(), { status: "accepted", eventId });
  const raw = await db
    .collection("raw_payloads")
    .findOne({ _id: event.rawPayloadId, eventId: event._id });
  assert.ok(
    raw?.body instanceof Binary &&
      Buffer.from(raw.body.value()).equals(valid.body),
  );
  assert.equal(
    await db.collection("deliveries").countDocuments({
      eventId: event._id,
      endpointId: "end_paypal0000000001",
    }),
    1,
  );
  const payment = await db.collection("payments").findOne({
    tenantId: connection.tenantId,
    provider: "paypal",
    paymentRef: "ORD-001",
  });
  assert.ok(payment);
  assert.equal(String(payment.capturedMinor), "1234");
  assert.equal(Number(payment.stateVersion), 1);
  const saved = await snapshot();
  assert.deepEqual(
    saved.map((row) => row.count),
    [1, 1, 1, 1],
  );
  stage = "replay";
  const replay = await post(valid);
  assert.equal(replay.statusCode, 200);
  assert.deepEqual(replay.json(), { status: "duplicate", eventId });
  assert.deepEqual(await snapshot(), saved);
  console.log(
    "PayPal 200 accepted then 200 duplicate with same ID, one event, raw, delivery and projection",
  );
}

let stage = "prepare";
try {
  await prepare();
  await exercise();
  console.log("PayPal local ingress passed", database);
} catch (error) {
  const reason =
    error instanceof assert.AssertionError
      ? "assertion"
      : error instanceof SyntaxError
        ? "invalid-json"
        : error instanceof Error && error.name === "TimeoutError"
          ? "deadline"
          : error instanceof Error && error.name.startsWith("Mongo")
            ? "database"
            : "operation";
  const line =
    error instanceof Error
      ? error.stack
          ?.split("\n")
          .find(
            (frame) =>
              /^\s+at /.test(frame) &&
              /paypal-mongo\.ts:\d+:\d+\)?$/.test(frame),
          )
          ?.match(/paypal-mongo\.ts:(\d+):\d+\)?$/)?.[1]
      : undefined;
  console.error("PayPal HTTP and MongoDB failed", {
    stage,
    reason,
    line: line ?? "unknown",
  });
  process.exitCode = 1;
} finally {
  await app.close();
  await client.close();
}
