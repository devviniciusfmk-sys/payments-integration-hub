// Local disposable replica set, no external gateway and no cleanup.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import Fastify from "fastify";
import { Binary, type Document, MongoClient } from "mongodb";
import {
  applyMigration,
  migrationChecksum,
  workerMigrationsReady,
} from "../../src/db/migrate.ts";
import { createMongoPaymentProjector } from "../../src/db/payments.ts";
import { adyenIngress } from "../../src/ingress/adyen.ts";
import { webhookRoutes } from "../../src/ingress/http.ts";
import {
  buildSignedAdyenBody,
  buildSignedAdyenItem,
  generateSyntheticAdyenKey,
} from "../../src/providers/adyen/fixtures.ts";
import type { AdyenNotificationItem } from "../../src/providers/adyen/index.ts";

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
const dbName = "ad_" + randomUUID().replaceAll("-", "");
const client = new MongoClient(uri, {
  monitorCommands: true,
  serverSelectionTimeoutMS: 3000,
});
const db = client.db(dbName);
const app = Fastify();
const tenantId = "demo-a";
const connectionId = "con_0123456789abcdef";
const key = generateSyntheticAdyenKey();
const now = new Date();
const names = ["events", "raw_payloads", "deliveries", "payments"];
const writes: string[] = [];
const sequence: string[] = [];
let normalizations = 0;
let projections = 0;
let badConfig = false;
let abortProjection = false;
let origin = "";
const entered = Promise.withResolvers<void>();
const release = Promise.withResolvers<void>();
const returnConfirmation = Promise.withResolvers<void>();
const projector = createMongoPaymentProjector(db);

function capture(id: string, value = 193) {
  return buildSignedAdyenItem(
    {
      pspReference: id,
      originalReference: "pay-" + id,
      eventDate: now.toISOString(),
      eventCode: "CAPTURE",
      amount: { currency: "BRL", value },
    },
    key,
  );
}

async function prepare() {
  await client.connect();
  assert.equal((await db.admin().command({ hello: 1 })).setName, "rs0");
  assert.equal((await db.listCollections().toArray()).length, 0);
  await db.createCollection("test_owner");
  assert.equal(
    await applyMigration({ MONGODB_URI: uri, MONGODB_DB: dbName }),
    0,
  );
  assert.equal(await workerMigrationsReady(db, 24), true);
  const ledger = db.collection<{ _id: number; checksum: string }>(
    "_migrations",
  );
  const checksum = migrationChecksum("0500-by-payment-k");
  assert.equal(
    (
      await ledger.updateOne(
        { _id: 500, checksum },
        { $set: { checksum: "mismatch" } },
      )
    ).matchedCount,
    1,
  );
  assert.equal(await workerMigrationsReady(db, 24), false);
  await ledger.updateOne(
    { _id: 500, checksum: "mismatch" },
    { $set: { checksum } },
  );
  assert.equal(await workerMigrationsReady(db, 24), true);
  assert.ok(await db.collection("events").indexExists("by_payment_k"));
  const indexes = await db.collection("events").indexes();
  assert.ok(indexes.some((i) => i.name === "uniq_event" && i.unique));
  assert.ok(indexes.every((i) => i.expireAfterSeconds === undefined));
  const rawIndexes = await db.collection("raw_payloads").indexes();
  assert.ok(
    rawIndexes.some(
      (i) => i.name === "ttl_raw" && Number(i.expireAfterSeconds) === 604800,
    ),
  );
  await db.collection<Document & { _id: string }>("connections").insertOne({
    _id: connectionId,
    tenantId,
    provider: "adyen",
    status: "active",
    createdAt: now,
    signing: { secretRef: "ADYEN_FIXTURE_HMAC_KEY", toleranceSec: 300 },
  });
  for (const i of [1, 2]) {
    await db.collection<Document & { _id: string }>("endpoints").insertOne({
      _id: "end_" + String(i).padStart(16, "0"),
      tenantId,
      status: "active",
      disabledReason: null,
      url: "http://127.0.0.1/unused",
      version: 1,
      eventTypes: ["payment.captured"],
      secrets: [
        {
          id: "demo",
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
  client.on("commandStarted", (event) => {
    if (
      ["insert", "update", "delete", "findAndModify", "bulkWrite"].includes(
        event.commandName,
      )
    )
      writes.push(event.commandName);
  });
  client.on("commandSucceeded", (event) => {
    if (event.commandName === "commitTransaction") sequence.push("committed");
  });
  app.addHook("onSend", async (_req, _reply, payload) => {
    sequence.push("send");
    return payload;
  });
  // Second registration exposes JSON receipts as a control only.
  for (const prefix of ["", "/control"]) {
    await app.register(webhookRoutes, {
      prefix,
      db,
      maxBodyBytes: 16384,
      secretFor: () => (badConfig ? "z".repeat(64) : key),
      adapters: [
        {
          ...adyenIngress,
          acknowledgment: prefix ? undefined : adyenIngress.acknowledgment,
          normalize(input) {
            normalizations++;
            return adyenIngress.normalize(input);
          },
        },
      ],
      projector: {
        async projectPayment(session, payment) {
          projections++;
          assert.ok(session.inTransaction());
          await projector.projectPayment(session, payment);
          if (abortProjection) throw new Error("synthetic abort");
          if (payment.paymentRef === "pay-delayed") {
            const commit = session.commitTransaction.bind(session);
            session.commitTransaction = async (options) => {
              await commit(options);
              await returnConfirmation.promise;
            };
          }
          if (payment.paymentRef === "pay-gate2") {
            const commit = session.commitTransaction.bind(session);
            session.commitTransaction = async (options) => {
              entered.resolve();
              await release.promise;
              await commit(options);
            };
          }
        },
      },
    });
  }
  origin = await app.listen({ host: "127.0.0.1", port: 0 });
}

async function post(
  items: AdyenNotificationItem[],
  status = 200,
  prefix = "",
  rawBody = buildSignedAdyenBody(items),
) {
  const response = await fetch(origin + prefix + "/webhooks/" + connectionId, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: Buffer.from(rawBody),
    redirect: "error",
    signal: AbortSignal.timeout(20000),
  });
  const body = await response.text();
  sequence.push("received");
  assert.equal(response.status, status);
  if (status === 200 && !prefix) {
    assert.equal(
      response.headers.get("content-type")?.split(";")[0].trim(),
      "text/plain",
    );
    assert.equal(Buffer.byteLength(body), 10);
    assert.equal(body, "[accepted]");
    return [];
  }
  const json = JSON.parse(body);
  if (status !== 200) {
    assert.deepEqual(json, {
      error:
        status === 401
          ? "invalid_signature"
          : status === 422
            ? "invalid_payload"
            : "retry_later",
    });
    return [];
  }
  const receipts: { status: string; eventId: string }[] = json.receipts;
  assert.equal(receipts.length, items.length);
  return receipts;
}

async function snapshot() {
  return Promise.all(
    names.map(async (name) => {
      const rows = await db.collection(name).find().sort({ _id: 1 }).toArray();
      // Compare every field, including stateVersion, without exposing raw bodies.
      return {
        count: rows.length,
        digest: createHash("sha256").update(JSON.stringify(rows)).digest("hex"),
      };
    }),
  );
}
type State = Awaited<ReturnType<typeof snapshot>>;
async function delta(before: State, expected: number[]) {
  const after = await snapshot();
  assert.deepEqual(
    after.map((row, i) => row.count - before[i].count),
    expected,
  );
  return after;
}

async function checkSaved(id: string) {
  const event = await db
    .collection("events")
    .findOne({ connectionId, tenantId, externalId: id + ":CAPTURE:true" });
  assert.ok(event);
  assert.equal(String(event.data.amountMinor), "193");
  assert.equal(
    await db
      .collection("raw_payloads")
      .countDocuments({ _id: event.rawPayloadId, eventId: event._id }),
    1,
  );
  const endpoints = await db
    .collection("deliveries")
    .distinct("endpointId", { eventId: event._id });
  assert.equal(endpoints.length, 2);
  const payment = await db
    .collection("payments")
    .findOne({ tenantId, provider: "adyen", paymentRef: "pay-" + id });
  assert.ok(payment);
  assert.equal(String(payment.capturedMinor), "193");
  assert.equal(Number(payment.stateVersion), 1);
  return event._id.toHexString();
}

async function rejectionCases() {
  const first = capture("gate1");
  const second = capture("gate2");
  const before = await snapshot();
  writes.length = 0;
  for (const invalid of [
    { ...second, merchantReference: "altered" },
    { ...second, additionalData: {} },
    { ...second, eventDate: "", additionalData: {} },
  ])
    await post([first, invalid], 401);
  for (const envelope of ["{", "{}"])
    await post([], 401, "", Buffer.from(envelope));
  badConfig = true;
  await post([first, second], 503);
  badConfig = false;
  assert.equal(normalizations, 0);
  assert.equal(projections, 0);
  assert.deepEqual(writes, []);
  assert.deepEqual(await snapshot(), before);
  console.log(
    "401 mixed, unsigned, malformed and 503 invalid key: zero write commands",
  );
  const authenticated = buildSignedAdyenItem(
    { pspReference: "bad", success: "invalid", eventDate: now.toISOString() },
    key,
  );
  await post([first, authenticated], 422);
  const audited = await delta(before, [0, 1, 0, 0]);
  assert.equal(
    await db.collection("raw_payloads").countDocuments({ eventId: null }),
    1,
  );
  assert.deepEqual(writes, ["insert"]);
  assert.equal(projections, 0);
  abortProjection = true;
  await post([capture("abort")], 503);
  abortProjection = false;
  assert.equal(projections, 1);
  assert.deepEqual(await snapshot(), audited);
  console.log(
    "422 authenticated: audit only. 503 projection abort: no partial writes",
  );
}

async function commitOrder() {
  const before = await snapshot();
  sequence.length = 0;
  const request = post([capture("gate1"), capture("gate2")]);
  try {
    await Promise.race([
      entered.promise,
      request.then(() => {
        throw new Error("Early response");
      }),
    ]);
    assert.deepEqual(sequence, []);
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual(sequence, []);
  } finally {
    release.resolve();
    await request;
  }
  assert.deepEqual(sequence, ["committed", "send", "received"]);
  await delta(before, [2, 2, 4, 2]);
  await checkSaved("gate1");
  await checkSaved("gate2");
  console.log(
    "KD-ACK",
    sequence.join(" -> "),
    "200 text/plain [accepted] 10 bytes",
  );
}

// Hold only the driver's return to the caller, after MongoDB has committed.
// The HTTP deadline must win and the next request must see the original ID.
async function delayedConfirmation() {
  const before = await snapshot();
  const calls = projections;
  const batch = [capture("delayed")];
  sequence.length = 0;
  const started = performance.now();
  try {
    await post(batch, 503);
    const elapsed = performance.now() - started;
    assert.ok(elapsed >= 14950 && elapsed < 20000);
    assert.deepEqual(sequence, ["committed", "send", "received"]);
    console.log("I3 committed before 503", Math.round(elapsed), "ms");
  } finally {
    returnConfirmation.resolve();
  }
  const after = await delta(before, [1, 1, 2, 1]);
  const original = await checkSaved("delayed");
  await post(batch);
  assert.deepEqual(await snapshot(), after);
  assert.equal(await checkSaved("delayed"), original);
  assert.equal(projections, calls + 1);
  console.log("I3 replay: 200 [accepted], one projection, original event ID");
}

async function batches(prefix: string) {
  const tag = prefix ? "json" : "adyen";
  const old = capture(tag + "old");
  await post([old]);
  const oldId = await checkSaved(tag + "old");
  const before = await snapshot();
  const mixed = [capture(tag + "a"), old, capture(tag + "b")];
  const results = await post(mixed, 200, prefix);
  const after = await delta(before, [2, 2, 4, 2]);
  const ids = [await checkSaved(tag + "a"), oldId, await checkSaved(tag + "b")];
  assert.equal(await checkSaved(tag + "old"), oldId);
  if (prefix)
    assert.deepEqual(
      results,
      ids.map((eventId, i) => ({
        eventId,
        status: i === 1 ? "duplicate" : "accepted",
      })),
    );
  const replay = await post(mixed, 200, prefix);
  if (prefix)
    assert.deepEqual(
      replay,
      ids.map((eventId) => ({ eventId, status: "duplicate" })),
    );
  assert.deepEqual(await snapshot(), after);
  const repeated = [capture(tag + "dup"), capture(tag + "dup", 999)];
  const pair = await post(repeated, 200, prefix);
  const saved = await delta(after, [1, 1, 2, 1]);
  const eventId = await checkSaved(tag + "dup");
  const duplicate = { eventId, status: "duplicate" };
  if (prefix)
    assert.deepEqual(pair, [{ eventId, status: "accepted" }, duplicate]);
  const again = await post(repeated, 200, prefix);
  if (prefix) assert.deepEqual(again, [duplicate, duplicate]);
  assert.deepEqual(await snapshot(), saved);
  console.log(
    tag,
    "KA6 +2/+2/+4/+2, KA7 +1/+1/+2/+1 first=193, both replays unchanged",
  );
}

let stage = "prepare";
try {
  await prepare();
  stage = "rejections";
  await rejectionCases();
  stage = "commit-order";
  await commitOrder();
  stage = "batch-ack";
  await batches("");
  stage = "batch-json";
  await batches("/control");
  stage = "delayed-confirmation";
  await delayedConfirmation();
  console.log("Adyen HTTP and MongoDB passed", dbName);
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
              /adyen-mongo\.ts:\d+:\d+\)?$/.test(frame),
          )
          ?.match(/adyen-mongo\.ts:(\d+):\d+\)?$/)?.[1]
      : undefined;
  console.error("Adyen HTTP and MongoDB failed", {
    stage,
    reason,
    line: line ?? "unknown",
  });
  process.exitCode = 1;
} finally {
  await app.close();
  await client.close();
}
