import { Binary, Int32, Long, type MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { up } from "../../migrations/0001-collections.ts";
import { up as up500 } from "../../migrations/0500-by-payment-k.ts";
import { createMongoClient } from "../../src/db/client.ts";
import {
  applyGatewayEvents,
  reprojectAllPayments,
} from "../../src/db/payments.ts";
import { eventTypeRank } from "../../src/domain/catalog.ts";
import type { NormalizedEvent } from "../../src/gateways/gateway.ts";
import {
  COMPARABLE_PAYMENT_KEYS,
  referenceProject,
} from "../property/reference-model.ts";

const mongoUri = process.env.MONGODB_URI;

describe.skipIf(!mongoUri)("payments MongoDB concurrency (real rs0)", () => {
  let client: MongoClient;
  const dbName = `hub_conc_${Date.now()}`;

  beforeAll(async () => {
    if (!mongoUri) {
      throw new Error("MONGODB_URI missing");
    }
    client = createMongoClient(mongoUri);
    await client.connect();
    await up(client.db(dbName));
    await up500(client.db(dbName));
  });

  afterAll(async () => {
    await client
      ?.db(dbName)
      .dropDatabase()
      .catch(() => undefined);
    await client?.close();
  });

  test("F15: 20 distinct events on a brand-new payment -> 20 accepted, 0 duplicate, 1 payment", async () => {
    const db = client.db(dbName);
    const paymentRef = "pay_f15_new";
    const events: NormalizedEvent[] = Array.from({ length: 20 }, (_, i) => ({
      provider: "adyen",
      externalId: `f15_evt_${String(i).padStart(2, "0")}`,
      type: i === 0 ? "payment.authorized" : "payment.captured",
      providerType: i === 0 ? "AUTHORISATION" : "CAPTURE",
      typeRank:
        i === 0
          ? eventTypeRank["payment.authorized"]
          : eventTypeRank["payment.captured"],
      occurredAt: new Date(Date.UTC(2026, 11, 26, 12, 0, i)),
      paymentRef,
      data:
        i === 0
          ? { amountMinor: 5000n, currency: "BRL" }
          : { amountMinor: 100n, currency: "BRL", captureRef: `c_${i}` },
    }));

    const results = await Promise.all(
      events.map((event) =>
        applyGatewayEvents(db, client, {
          tenantId: "demo-tenant",
          connectionId: `con_${"f".repeat(16)}`,
          rawBody: Buffer.from(JSON.stringify({ id: event.externalId })),
          contentType: "application/json",
          receivedAt: new Date("2026-12-26T15:30:00Z"),
          events: [event],
        }),
      ),
    );

    const accepted = results.filter((r) => r.status === "accepted").length;
    const duplicates = results.filter((r) => r.status === "duplicate").length;
    const writeConflicts = results.reduce((s, r) => s + r.writeConflicts, 0);
    const paymentDupRetries = results.reduce(
      (s, r) => s + r.paymentDuplicateRetries,
      0,
    );
    console.info(
      `[F15] accepted=${accepted} duplicates=${duplicates} writeConflicts=${writeConflicts} paymentDuplicateRetries=${paymentDupRetries}`,
    );

    expect(accepted).toBe(20);
    expect(duplicates).toBe(0);

    const payments = await db
      .collection("payments")
      .find({ tenantId: "demo-tenant", provider: "adyen", paymentRef })
      .toArray();
    expect(payments).toHaveLength(1);
    const doc = payments[0];
    expect(doc).toBeDefined();
    if (!doc) return;
    const toBig = (v: unknown) =>
      v instanceof Long ? v.toBigInt() : BigInt(v as number);
    const toNum = (v: unknown) =>
      v instanceof Int32 ? v.valueOf() : Number(v);
    const normIds = (items: Array<Record<string, unknown>>) =>
      items.map((item) => ({
        ref: item.ref,
        status: item.status,
        amountMinor: toBig(item.amountMinor),
        externalIds: item.externalIds,
        externalIdsOmitted: toNum(item.externalIdsOmitted),
      }));
    const actualComparable: Record<string, unknown> = {
      tenantId: doc.tenantId,
      provider: doc.provider,
      paymentRef: doc.paymentRef,
      state: doc.state,
      currency: doc.currency,
      currencyConflict: doc.currencyConflict,
      capturedMinor: toBig(doc.capturedMinor),
      refundAppliedMinor: toBig(doc.refundAppliedMinor),
      refundAwaitingCaptureMinor: toBig(doc.refundAwaitingCaptureMinor),
      chargebackAppliedMinor: toBig(doc.chargebackAppliedMinor),
      netMinor: toBig(doc.netMinor),
      captures: normIds(doc.captures as Array<Record<string, unknown>>),
      refunds: normIds(doc.refunds as Array<Record<string, unknown>>),
      disputes: normIds(doc.disputes as Array<Record<string, unknown>>),
      capturesOmitted: toNum(doc.capturesOmitted),
      refundsOmitted: toNum(doc.refundsOmitted),
      disputesOmitted: toNum(doc.disputesOmitted),
      anomalies: doc.anomalies,
      anomaliesOmitted: toNum(doc.anomaliesOmitted),
      eventCount: toNum(doc.eventCount),
      projectedEventCount: toNum(doc.projectedEventCount),
      projectionVersion: toNum(doc.projectionVersion),
      lastEventAt: doc.lastEventAt,
    };
    const expectedF15 = referenceProject(
      events.map((e) => ({
        tenantId: "demo-tenant",
        connectionId: `con_${"f".repeat(16)}`,
        provider: e.provider,
        paymentRef: e.paymentRef,
        externalId: e.externalId,
        type: e.type,
        providerType: e.providerType,
        typeRank: e.typeRank,
        occurredAt: e.occurredAt,
        data: e.data,
      })),
    );
    expect(Object.keys(actualComparable)).toEqual([...COMPARABLE_PAYMENT_KEYS]);
    expect(actualComparable).toEqual(expectedF15);
    expect(actualComparable.capturedMinor).toBe(1900n);
  });

  test("20 copies of the same event -> 1 accepted, 19 duplicate", async () => {
    const db = client.db(dbName);
    const event: NormalizedEvent = {
      provider: "paypal",
      externalId: "WH-DUP-001",
      type: "payment.captured",
      providerType: "PAYMENT.CAPTURE.COMPLETED",
      typeRank: eventTypeRank["payment.captured"],
      occurredAt: new Date("2026-12-26T12:00:00Z"),
      paymentRef: "pay_dup_20",
      data: { amountMinor: 1000n, currency: "USD", captureRef: "cap_dup" },
    };

    const results = await Promise.all(
      Array.from({ length: 20 }, () =>
        applyGatewayEvents(db, client, {
          tenantId: "demo-tenant",
          connectionId: `con_${"e".repeat(16)}`,
          rawBody: Buffer.from('{"id":"WH-DUP-001"}'),
          contentType: "application/json",
          receivedAt: new Date("2026-12-26T15:30:00Z"),
          events: [event],
        }),
      ),
    );

    expect(results.filter((r) => r.status === "accepted")).toHaveLength(1);
    expect(results.filter((r) => r.status === "duplicate")).toHaveLength(19);
    expect(
      await db.collection("events").countDocuments({
        tenantId: "demo-tenant",
        externalId: "WH-DUP-001",
      }),
    ).toBe(1);
  });

  test("50 parallel events on one payment match reference model and reproject cleanly", async () => {
    const db = client.db(dbName);
    const paymentRef = "pay_conc_50";
    const events: NormalizedEvent[] = Array.from({ length: 50 }, (_, i) => {
      const isRefund = i >= 30;
      const type = isRefund ? "payment.refunded" : "payment.captured";
      return {
        provider: "adyen",
        externalId: `p50_evt_${String(i).padStart(2, "0")}`,
        type,
        providerType: isRefund ? "REFUND" : "CAPTURE",
        typeRank: eventTypeRank[type],
        occurredAt: new Date(Date.UTC(2026, 11, 26, 12, 0, i)),
        paymentRef,
        data: isRefund
          ? { amountMinor: 50n, currency: "EUR", refundRef: `r_${i - 30}` }
          : { amountMinor: 100n, currency: "EUR", captureRef: `c_${i}` },
      };
    });

    const results = await Promise.all(
      events.map((event) =>
        applyGatewayEvents(db, client, {
          tenantId: "demo-tenant",
          connectionId: `con_${"c".repeat(16)}`,
          rawBody: Buffer.from(JSON.stringify({ id: event.externalId })),
          contentType: "application/json",
          receivedAt: new Date("2026-12-26T15:30:00Z"),
          events: [event],
        }),
      ),
    );
    const writeConflicts = results.reduce((s, r) => s + r.writeConflicts, 0);
    const paymentDupRetries = results.reduce(
      (s, r) => s + r.paymentDuplicateRetries,
      0,
    );
    console.info(
      `[50-parallel] accepted=${results.filter((r) => r.status === "accepted").length} writeConflicts=${writeConflicts} paymentDuplicateRetries=${paymentDupRetries}`,
    );

    expect(results.every((r) => r.status === "accepted")).toBe(true);
    const expected = referenceProject(
      events.map((e) => ({
        tenantId: "demo-tenant",
        provider: e.provider,
        paymentRef: e.paymentRef,
        externalId: e.externalId,
        type: e.type,
        providerType: e.providerType,
        typeRank: e.typeRank,
        occurredAt: e.occurredAt,
        data: e.data,
      })),
    );
    const doc = await db.collection("payments").findOne({
      tenantId: "demo-tenant",
      provider: "adyen",
      paymentRef,
    });
    expect(doc).not.toBeNull();
    if (!doc) {
      return;
    }
    const toBig = (v: unknown) =>
      v instanceof Long ? v.toBigInt() : BigInt(v as number);
    expect(doc.state).toBe(expected.state);
    expect(toBig(doc.capturedMinor)).toBe(expected.capturedMinor);
    expect(toBig(doc.refundAppliedMinor)).toBe(expected.refundAppliedMinor);
    expect(toBig(doc.netMinor)).toBe(expected.netMinor);

    const reproj = await reprojectAllPayments(db, client);
    expect(reproj.reprojected).toBeGreaterThanOrEqual(3);
  });

  test("D-S1: mixed Adyen batch [new1, old, new2] persists new1/new2 without loss and replays idempotently", async () => {
    const db = client.db(dbName);
    const tenantId = "demo-tenant";
    const connectionId = `con_${"d".repeat(16)}`;
    const paymentRef = "pay_ds1_mixed_batch";
    const endpointId = `end_${"d".repeat(16)}`;
    const epNow = new Date("2026-12-26T15:30:00Z");
    await db
      .collection<{ _id: string; [key: string]: unknown }>("endpoints")
      .insertOne({
        _id: endpointId,
        tenantId,
        url: "https://example.test/ds1",
        status: "active",
        disabledReason: null,
        secrets: [
          {
            id: "sec_ds1",
            keyVersion: "v1",
            iv: new Binary(Buffer.alloc(12, 1)),
            ciphertext: new Binary(Buffer.alloc(32, 2)),
            tag: new Binary(Buffer.alloc(16, 3)),
            createdAt: epNow,
            expiresAt: null,
          },
        ],
        eventTypes: ["payment.captured"],
        version: new Int32(1),
        createdAt: epNow,
        updatedAt: epNow,
      });

    const makeCap = (
      externalId: string,
      captureRef: string,
      amountMinor: bigint,
      sec: number,
    ): NormalizedEvent => ({
      provider: "adyen",
      externalId,
      type: "payment.captured",
      providerType: "CAPTURE",
      typeRank: eventTypeRank["payment.captured"],
      occurredAt: new Date(Date.UTC(2026, 11, 26, 13, 0, sec)),
      paymentRef,
      data: { amountMinor, currency: "BRL", captureRef },
    });

    const oldEvt = makeCap("ds1_old:CAPTURE:true", "cap_old", 300n, 1);
    const new1Evt = makeCap("ds1_new1:CAPTURE:true", "cap_new1", 100n, 2);
    const new1DupEvt = makeCap("ds1_new1:CAPTURE:true", "cap_new1", 900n, 2);
    const new2Evt = makeCap("ds1_new2:CAPTURE:true", "cap_new2", 500n, 3);
    const mixedBatch = [new1Evt, oldEvt, new2Evt, new1DupEvt];

    const seed = await applyGatewayEvents(db, client, {
      tenantId,
      connectionId,
      rawBody: Buffer.from('{"seed":true}'),
      contentType: "application/json",
      receivedAt: new Date("2026-12-26T15:30:00Z"),
      events: [oldEvt],
    });
    expect(seed.status).toBe("accepted");
    if (seed.status === "accepted") {
      expect(seed.eventIds).toHaveLength(1);
    }

    // Mixed batch with new1 + already-stored old + new2 + intra-batch dup of new1 (different amount).
    const mixed = await applyGatewayEvents(db, client, {
      tenantId,
      connectionId,
      rawBody: Buffer.from('{"mixed":true}'),
      contentType: "application/json",
      receivedAt: new Date("2026-12-26T15:30:05Z"),
      events: mixedBatch,
    });
    expect(mixed.status).toBe("accepted");
    if (mixed.status === "accepted") {
      expect(mixed.eventIds).toHaveLength(2);
      expect(mixed.deliveryCount).toBe(2);
    }

    const stored = await db
      .collection("events")
      .find({ tenantId, connectionId, paymentRef })
      .toArray();
    expect(stored.map((doc) => doc.externalId).sort()).toEqual([
      "ds1_new1:CAPTURE:true",
      "ds1_new2:CAPTURE:true",
      "ds1_old:CAPTURE:true",
    ]);

    // First occurrence of new1Evt (100n) must win over new1DupEvt (900n).
    const storedNew1 = stored.find(
      (doc) => doc.externalId === "ds1_new1:CAPTURE:true",
    );
    const new1Amount = storedNew1?.data?.amountMinor;
    expect(
      new1Amount instanceof Long ? new1Amount.toBigInt() : BigInt(new1Amount),
    ).toBe(100n);

    const eventCountBefore = await db
      .collection("events")
      .countDocuments({ tenantId, connectionId, paymentRef });
    const rawCountBefore = await db
      .collection("raw_payloads")
      .countDocuments({ tenantId });
    const deliveryCountBefore = await db
      .collection("deliveries")
      .countDocuments({ tenantId, endpointId });
    expect(eventCountBefore).toBe(3);
    expect(deliveryCountBefore).toBe(3);

    const payment = await db
      .collection("payments")
      .findOne({ tenantId, provider: "adyen", paymentRef });
    expect(payment).not.toBeNull();
    const captured = payment?.capturedMinor;
    expect(
      captured instanceof Long ? captured.toBigInt() : BigInt(captured),
    ).toBe(900n);

    // Re-sending the exact same 4-item mixed batch must be 100% idempotent.
    const replay = await applyGatewayEvents(db, client, {
      tenantId,
      connectionId,
      rawBody: Buffer.from('{"mixed":true}'),
      contentType: "application/json",
      receivedAt: new Date("2026-12-26T15:30:10Z"),
      events: mixedBatch,
    });
    expect(replay.status).toBe("duplicate");
    if (replay.status === "duplicate") {
      const owner = stored.find(
        (doc) => doc._id.toHexString() === replay.eventId,
      );
      expect(owner?.externalId).toBe(replay.externalId);
    }
    const eventCountAfter = await db
      .collection("events")
      .countDocuments({ tenantId, connectionId, paymentRef });
    const rawCountAfter = await db
      .collection("raw_payloads")
      .countDocuments({ tenantId });
    const deliveryCountAfter = await db
      .collection("deliveries")
      .countDocuments({ tenantId, endpointId });
    expect(eventCountAfter).toBe(eventCountBefore);
    expect(rawCountAfter).toBe(rawCountBefore);
    expect(deliveryCountAfter).toBe(deliveryCountBefore);

    await db
      .collection<{ _id: string }>("endpoints")
      .deleteOne({ _id: endpointId });
  });

  test("D-S2: applyGatewayEvents refuses out-of-range BSON Long amounts before writing", async () => {
    const db = client.db(dbName);
    const tenantId = "demo-tenant";
    const connectionId = `con_${"b".repeat(16)}`;
    const paymentRef = "pay_ds2_long_guard";

    for (const [idx, badAmount] of [-1n, 2n ** 63n, 2n ** 70n].entries()) {
      await expect(
        applyGatewayEvents(db, client, {
          tenantId,
          connectionId,
          rawBody: Buffer.from(`{"bad":${idx}}`),
          contentType: "application/json",
          receivedAt: new Date("2026-12-26T15:30:00Z"),
          events: [
            {
              provider: "adyen",
              externalId: `ds2_bad_${idx}:CAPTURE:true`,
              type: "payment.captured",
              providerType: "CAPTURE",
              typeRank: eventTypeRank["payment.captured"],
              occurredAt: new Date(Date.UTC(2026, 11, 26, 13, 1, idx)),
              paymentRef,
              data: {
                amountMinor: badAmount,
                currency: "BRL",
                captureRef: `cap_bad_${idx}`,
              },
            },
          ],
        }),
      ).rejects.toThrow(RangeError);
    }

    expect(
      await db
        .collection("events")
        .countDocuments({ tenantId, connectionId, paymentRef }),
    ).toBe(0);
    expect(
      await db
        .collection("payments")
        .countDocuments({ tenantId, provider: "adyen", paymentRef }),
    ).toBe(0);
  });
});
