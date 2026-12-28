import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { encodeGlobalID } from "@pothos/plugin-relay";
import { MongoClient } from "mongodb";
import { z } from "zod";
import { demoMongoUri } from "./demo-mongo-socket.ts";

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
  const secret = parseEnv(
    await readFile(join(session.runDir, ".env.test.local"), "utf8"),
  ).STRIPE_FIXTURE_SECRET;
  if (!secret) throw new Error("Missing launcher signing fixture");
  const token = (
    await readFile(join(session.runDir, "fixtures/secrets/local-token"), "utf8")
  ).trim();
  const db = client.db(session.database);
  const events = demoEvents();
  const submit = async (body: string) => {
    const stamp = Math.floor(Date.now() / 1000);
    const digest = createHmac("sha256", secret)
      .update(`${stamp}.${body}`)
      .digest("hex");
    return receipt.parse(
      await post(`${origin}/webhooks/${connectionId}`, body, {
        "stripe-signature": `t=${stamp},v1=${digest}`,
      }),
    );
  };
  try {
    // Only the binding and the lookup of opaque GraphQL IDs use the launcher socket.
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
    async function graphql(query: string) {
      const result = await post(
        `${origin}/graphql`,
        JSON.stringify({ query }),
        {
          authorization: `Bearer ${token}`,
        },
      );
      if (result.errors || !result.data)
        throw new Error("GraphQL could not read the demo payments");
      return result.data;
    }
    const captured = await submit(events.capture);
    const refunded = await submit(events.refund);
    const reorderedId = await paymentId(events.reordered);
    const pending = await graphql(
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
    const data = await graphql(query);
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
