import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { encodeGlobalID } from "@pothos/plugin-relay";
import Fastify from "fastify";
import { type Db, MongoClient } from "mongodb";
import { z } from "zod";
import { up as createCollections } from "../migrations/0001-collections.ts";
import { up as createCircuitHistory } from "../migrations/0002-circuit-history.ts";
import { readConfig, readGraphqlCursorKey } from "../src/config.ts";
import { registerGraphql } from "../src/graphql/routes.ts";
import { webhookRoutes } from "../src/ingress/http.ts";
import { workOnce } from "../src/worker/process.ts";
import { demoMongoUri } from "./demo-mongo-socket.ts";
import { withFixtureDb } from "./local-fixture-db.ts";

const sessionSchema = z.object({
  path: z.string(),
  runDir: z.string(),
  port: z.coerce.number().int().min(1024).max(65535),
  database: z.literal("hub"),
});
const tenantId = "demo-tenant";
const connectionId = "con_liveDemo0000000001";
const receipt = z.object({
  status: z.enum(["accepted", "duplicate"]),
  eventId: z.string().regex(/^[a-f0-9]{24}$/),
});

function demoEvents() {
  const run = randomBytes(12).toString("hex");
  const now = Math.floor(Date.now() / 1000);
  const direct = `pi_${run}A`;
  const reordered = `pi_${run}B`;
  function capture(ref: string, index: number) {
    return JSON.stringify({
      id: `evt_${run}${index}`,
      type: "charge.captured",
      created: now - 1,
      data: {
        object: {
          id: `ch_${run}${index}`,
          payment_intent: ref,
          amount_captured: 1000,
          currency: "usd",
        },
      },
    });
  }
  const refund = JSON.stringify({
    id: `evt_${run}2`,
    type: "refund.updated",
    created: now,
    data: {
      object: {
        id: `re_${run}`,
        payment_intent: reordered,
        amount: 250,
        currency: "usd",
        status: "succeeded",
      },
    },
  });
  return {
    direct,
    reordered,
    capture: capture(direct, 1),
    refund,
    lateCapture: capture(reordered, 3),
  };
}

async function post(
  url: string,
  body: string,
  headers: Record<string, string>,
) {
  const response = await fetch(url, {
    method: "POST",
    body,
    headers: { "content-type": "application/json", ...headers },
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok)
    throw new Error(`Local API returned HTTP ${response.status}`);
  return response.json();
}

async function submitCapture(origin: string, secret: string, body: string) {
  const stamp = Math.floor(Date.now() / 1000);
  const digest = createHmac("sha256", secret)
    .update(`${stamp}.${body}`)
    .digest("hex");
  return receipt.parse(
    await post(`${origin}/webhooks/${connectionId}`, body, {
      "stripe-signature": `t=${stamp},v1=${digest}`,
    }),
  );
}

async function graphql(
  origin: string,
  token: string,
  query: string,
  variables = {},
) {
  const result = await post(
    `${origin}/graphql`,
    JSON.stringify({ query, variables }),
    {
      authorization: `Bearer ${token}`,
    },
  );
  if (result.errors || !result.data)
    throw new Error("Local GraphQL operation failed");
  return result.data;
}

async function bindConnection(db: Db) {
  await db.collection<{ _id: string }>("connections").updateOne(
    {
      _id: connectionId,
      tenantId,
      provider: "stripe",
      status: "active",
      "signing.secretRef": "STRIPE_FIXTURE_SECRET",
    },
    {
      $setOnInsert: {
        signing: { secretRef: "STRIPE_FIXTURE_SECRET", toleranceSec: 300 },
        createdAt: new Date(),
      },
    },
    { upsert: true },
  );
}

// The launcher worker rejects private destinations. Only this fresh queue can
// deliver to the disposable receiver, and only this worker claims its jobs.
async function demonstrateRetry(
  db: Db,
  env: NodeJS.ProcessEnv,
  secret: string,
  token: string,
  body: string,
) {
  const settings = readConfig(env);
  if (!settings.ok) throw new Error(settings.messages.join(", "));
  const config = settings.config;
  await createCollections(db);
  await createCircuitHistory(db);
  await bindConnection(db);

  const addresses = await lookup("localhost", { all: true });
  assert(
    addresses.length &&
      addresses.every(
        ({ address }) => address === "127.0.0.1" || address === "::1",
      ),
    "Receiver requires loopback localhost",
  );
  const received: string[] = [];
  const acceptedTypes = new Set(["payment.refunded"]);
  const receiver = Fastify({ bodyLimit: config.maxBodyBytes });
  receiver.post<{ Body: { type?: string } }>("/webhook", (req, reply) => {
    const id = req.headers["webhook-id"];
    if (typeof id !== "string" || typeof req.body?.type !== "string")
      return reply.code(400).send();
    received.push(id);
    return acceptedTypes.has(req.body.type)
      ? reply.code(204).send()
      : reply.code(422).send({ error: "unsupported_event_type" });
  });
  const app = Fastify();
  try {
    await receiver.listen({ port: 0, host: addresses[0].address });
    const address = receiver.server.address();
    assert(address && typeof address !== "string");
    await app.register(webhookRoutes, {
      db,
      maxBodyBytes: config.maxBodyBytes,
      secretFor: () => secret,
    });
    registerGraphql(app, db, config, readGraphqlCursorKey(env));
    const origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const call = (query: string, variables = {}) =>
      graphql(origin, token, query, variables);
    const { createEndpoint } = await call(
      `mutation($url: String!, $key: String!) {
        createEndpoint(url: $url, eventTypes: [PAYMENT_CAPTURED], idempotencyKey: $key) {
          __typename ... on EndpointSecret { endpointId }
        }
      }`,
      {
        url: `http://localhost:${address.port}/webhook`,
        key: randomBytes(16).toString("hex"),
      },
    );
    assert.equal(createEndpoint.__typename, "EndpointSecret");
    const event = await submitCapture(origin, secret, body);
    assert.equal(event.status, "accepted");
    const { event: queued } = await call(
      `query($id: ID!) { event(id: $id) { deliveries(first: 2) { edges { node { id endpointId status } } } } }`,
      { id: encodeGlobalID("PaymentEvent", event.eventId) },
    );
    assert.equal(queued.deliveries.edges.length, 1);
    const job = queued.deliveries.edges[0].node;
    assert.equal(job.endpointId, createEndpoint.endpointId);
    assert.equal(job.status, "PENDING");

    async function deliver() {
      assert.equal(await workOnce(db, "demo-receiver", config), "completed");
      const { delivery } = await call(
        `query($id: ID!) {
        delivery(id: $id) { status attempts(first: 3) { edges { node { attemptNo httpStatus } } } }
      }`,
        { id: job.id },
      );
      return delivery;
    }
    const failed = await deliver();
    assert.equal(failed.status, "DEAD");
    assert.deepEqual(failed.attempts.edges, [
      { node: { attemptNo: 1, httpStatus: 422 } },
    ]);
    assert.equal(received.length, 1);
    assert.match(received[0], /^msg_[0-9a-f]{24}$/);
    console.log(
      `Delivery ${failed.status}: HTTP 422, webhook-id ${received[0]}`,
    );

    acceptedTypes.add("payment.captured");
    const { retryDelivery } = await call(
      `mutation($id: ID!, $key: String!) {
        retryDelivery(deliveryId: $id, idempotencyKey: $key) { __typename ... on DeliveryRetried { deliveryId } }
      }`,
      { id: job.id, key: randomBytes(16).toString("hex") },
    );
    assert.deepEqual(retryDelivery, {
      __typename: "DeliveryRetried",
      deliveryId: job.id,
    });
    console.log(
      "Receiver fixed. GraphQL retryDelivery accepted the same delivery.",
    );
    const retried = await deliver();
    assert.equal(retried.status, "SUCCEEDED");
    assert.deepEqual(retried.attempts.edges, [
      { node: { attemptNo: 1, httpStatus: 422 } },
      { node: { attemptNo: 2, httpStatus: 204 } },
    ]);
    assert.deepEqual(received, [received[0], received[0]]);
    console.log(
      `Delivery ${retried.status}: HTTP 204, webhook-id ${received[1]}`,
    );
  } finally {
    try {
      await app.close();
    } finally {
      await receiver.close();
    }
  }
}

async function runLiveDemo() {
  const descriptor = await readFile(".hub-demo-session.json", "utf8").catch(
    () => {
      throw new Error(
        "Start scripts/start-local.sh in this checkout and wait for hub ready.",
      );
    },
  );
  const session = sessionSchema.parse(JSON.parse(descriptor));
  const origin = `http://127.0.0.1:${session.port}`;
  const client = new MongoClient(demoMongoUri(session.path), {
    serverSelectionTimeoutMS: 3000,
  });
  const fixtureEnv = parseEnv(
    await readFile(join(session.runDir, ".env.test.local"), "utf8"),
  );
  const secret = fixtureEnv.STRIPE_FIXTURE_SECRET;
  if (!secret) throw new Error("Missing launcher signing fixture");
  const token = (
    await readFile(join(session.runDir, "fixtures/secrets/local-token"), "utf8")
  ).trim();
  const db = client.db(session.database);
  const events = demoEvents();
  const submit = (body: string) => submitCapture(origin, secret, body);
  try {
    // The original payment scenarios stay available in the launcher database.
    await bindConnection(db);
    async function paymentId(ref: string) {
      const row = await db
        .collection("payments")
        .findOne(
          { tenantId, provider: "stripe", paymentRef: ref },
          { projection: { _id: 1 } },
        );
      if (!row) throw new Error("Missing payment for this round");
      return encodeGlobalID("Payment", row._id.toHexString());
    }
    const captured = await submit(events.capture);
    const refunded = await submit(events.refund);
    const reorderedId = await paymentId(events.reordered);
    const pending = await graphql(
      origin,
      token,
      `{ payment(id: "${reorderedId}") { state eventCount capturedMinor refundAwaitingCaptureMinor } }`,
    );
    assert.deepEqual(pending.payment, {
      state: "PENDING",
      eventCount: 1,
      capturedMinor: "0",
      refundAwaitingCaptureMinor: "250",
    });
    const late = await submit(events.lateCapture);
    assert.equal(captured.status, "accepted");
    assert.equal(refunded.status, "accepted");
    assert.equal(late.status, "accepted");
    assert.deepEqual(await submit(events.capture), {
      ...captured,
      status: "duplicate",
    });

    const query = `query LiveDemo {
  capture: payment(id: "${await paymentId(events.direct)}") { paymentRef state eventCount capturedMinor refundAppliedMinor netMinor }
  refundBeforeCapture: payment(id: "${reorderedId}") { paymentRef state eventCount capturedMinor refundAppliedMinor netMinor }
  replayedEvent: event(id: "${encodeGlobalID("PaymentEvent", captured.eventId)}") { id paymentRef type }
}`;
    const data = await graphql(origin, token, query);
    assert.deepEqual(data, {
      capture: {
        paymentRef: events.direct,
        state: "CAPTURED",
        eventCount: 1,
        capturedMinor: "1000",
        refundAppliedMinor: "0",
        netMinor: "1000",
      },
      refundBeforeCapture: {
        paymentRef: events.reordered,
        state: "PARTIALLY_REFUNDED",
        eventCount: 2,
        capturedMinor: "1000",
        refundAppliedMinor: "250",
        netMinor: "750",
      },
      replayedEvent: {
        id: encodeGlobalID("PaymentEvent", captured.eventId),
        paymentRef: events.direct,
        type: "PAYMENT_CAPTURED",
      },
    });
    console.log(
      "3 events accepted. The duplicate returned the original event ID.",
    );
    console.log("Refund before capture: PENDING with 250 awaiting capture.");
    console.log(JSON.stringify(data, null, 2));
    await withFixtureDb(
      demoMongoUri(session.path),
      "h_test",
      async (fixture) => {
        const env = {
          ...parseEnv(await readFile(".env.example", "utf8")),
          ...fixtureEnv,
          NODE_ENV: "test",
          AUTH_TOKENS_FILE: join(session.runDir, "fixtures/auth.local.json"),
          MONGODB_URI: demoMongoUri(session.path),
          MONGODB_DB: fixture.databaseName,
          ALLOW_PRIVATE_DESTINATIONS: "true",
        };
        await demonstrateRetry(fixture, env, secret, token, events.capture);
      },
    );
    console.log(`Run in GraphiQL at ${origin}/graphql:\n${query}`);
  } finally {
    await client.close();
  }
}
try {
  await runLiveDemo();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Live demo failed");
  process.exitCode = 1;
}
