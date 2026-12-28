import {
  type Db,
  type MongoClient,
  MongoServerError,
  type ObjectId,
} from "mongodb";
import { describe, expect, test } from "vitest";
import { byPaymentKKeys } from "../../migrations/0500-by-payment-k.ts";
import {
  applyGatewayEvents,
  MAX_TRANSIENT_TX_RETRIES,
  toPaymentDocumentFields,
} from "../../src/db/payments.ts";
import { MAX_AMOUNT_MINOR, MAX_BSON_LONG } from "../../src/domain/money.ts";
import { projectPayment } from "../../src/domain/project.ts";
import {
  buildSignedAdyenBody,
  buildSignedAdyenItem,
  generateSyntheticAdyenKey,
} from "../../src/providers/adyen/fixtures.ts";
import { AdyenGateway } from "../../src/providers/adyen/index.ts";
import {
  generateSyntheticPayPalKeyPair,
  signPayPalFixture,
} from "../../src/providers/paypal/fixtures.ts";
import { PayPalGateway } from "../../src/providers/paypal/index.ts";
import {
  COMPARABLE_PAYMENT_KEYS,
  referenceProject,
} from "../property/reference-model.ts";

describe("Limit regression tests", () => {
  const receivedAt = new Date("2026-12-26T12:00:00Z");
  const adyen = new AdyenGateway();
  const paypal = new PayPalGateway();
  const adyenKey = generateSyntheticAdyenKey();
  const ppKeys = generateSyntheticPayPalKeyPair();

  const normalizeAdyen = (overrides: Record<string, unknown> = {}) => {
    const body = buildSignedAdyenBody([
      buildSignedAdyenItem(
        { eventCode: "CAPTURE", originalReference: "P1", ...overrides },
        adyenKey,
      ),
    ]);
    return adyen.normalize({ provider: "adyen", body, receivedAt })[0];
  };

  const normalizePayPal = async (
    resourceOverrides: Record<string, unknown> = {},
    eventOverrides: Record<string, unknown> = {},
  ) => {
    const event = {
      id: "WH-123456789",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      create_time: receivedAt.toISOString(),
      resource: {
        id: "C1",
        amount: { currency_code: "USD", value: "10.00" },
        ...resourceOverrides,
      },
      ...eventOverrides,
    };
    const { rawBody, headers } = signPayPalFixture({ event, keys: ppKeys });
    expect(
      await paypal.verify({
        rawBody,
        headers,
        webhookId: ppKeys.webhookId,
        resolveCertificate: () => ppKeys.publicKeyPem,
      }),
    ).toMatchObject({ ok: true });
    return paypal.normalize({
      provider: "paypal",
      body: rawBody,
      receivedAt,
    })[0];
  };

  test("enforces Adyen and PayPal bounds (10^12 cap, ISO 4217, missing currency, future, text255, WH id, refund resource.id)", async () => {
    expect(
      normalizeAdyen({
        amount: { value: Number(MAX_AMOUNT_MINOR), currency: "BRL" },
      })?.data?.amountMinor,
    ).toBe(MAX_AMOUNT_MINOR);
    expect(() =>
      normalizeAdyen({
        amount: { value: Number(MAX_AMOUNT_MINOR) + 1, currency: "BRL" },
      }),
    ).toThrow();
    expect(() =>
      normalizeAdyen({ amount: { value: 1, currency: "ZZZ" } }),
    ).toThrow();
    expect(() =>
      normalizeAdyen({ amount: { value: 1000, currency: null } }),
    ).toThrow();
    expect(() =>
      normalizeAdyen({ eventDate: "2099-01-01T00:00:00Z" }),
    ).toThrow();
    expect(() => normalizeAdyen({ originalReference: "p\u0000x" })).toThrow();

    expect(
      (
        await normalizePayPal({
          amount: { value: "10000000000.00", currency_code: "USD" },
        })
      )?.data?.amountMinor,
    ).toBe(MAX_AMOUNT_MINOR);
    await expect(
      normalizePayPal({
        amount: { value: "10000000000.01", currency_code: "USD" },
      }),
    ).rejects.toThrow();
    await expect(
      normalizePayPal({ amount: { value: "1", currency_code: "ZZZ" } }),
    ).rejects.toThrow();
    await expect(normalizePayPal({}, { id: "x" })).rejects.toThrow();
    await expect(
      normalizePayPal({}, { create_time: "2099-01-01T00:00:00Z" }),
    ).rejects.toThrow();
    await expect(
      normalizePayPal(
        { id: undefined },
        { event_type: "PAYMENT.CAPTURE.REFUNDED" },
      ),
    ).rejects.toThrow();
    await expect(normalizePayPal({ id: "A".repeat(256) })).rejects.toThrow();
  });

  test("links PayPal refund to capture via supplementary_data.related_ids.capture_id", async () => {
    const capture = await normalizePayPal();
    const refund = await normalizePayPal(
      {
        id: "R1",
        supplementary_data: { related_ids: { capture_id: "C1" } },
      },
      { id: "WH-123456788", event_type: "PAYMENT.CAPTURE.REFUNDED" },
    );
    expect(capture?.paymentRef).toBe("C1");
    expect(refund?.paymentRef).toBe("C1");
  });

  test("Nota 06 §5 PayPal rejects missing anchor/dispute_id and documents order_id vs capture_id split", async () => {
    await expect(
      normalizePayPal(
        { id: undefined, supplementary_data: undefined },
        { event_type: "PAYMENT.AUTHORIZATION.CREATED" },
      ),
    ).rejects.toThrow(/paymentRef anchor/);

    await expect(
      normalizePayPal(
        {
          id: "TX-NOT-DISPUTE",
          dispute_id: "PP-D-999",
          disputed_transactions: undefined,
        },
        { event_type: "CUSTOMER.DISPUTE.CREATED" },
      ),
    ).rejects.toThrow(/paymentRef anchor/);

    await expect(
      normalizePayPal(
        {
          id: "RES-ONLY",
          dispute_id: undefined,
          disputed_transactions: [{ seller_transaction_id: "ORD-DISP-1" }],
        },
        { event_type: "CUSTOMER.DISPUTE.CREATED" },
      ),
    ).rejects.toThrow(/dispute_id/);

    const captureWithOrder = await normalizePayPal({
      id: "CAP-SPLIT",
      supplementary_data: { related_ids: { order_id: "ORD-SPLIT" } },
    });
    const refundWithCaptureOnly = await normalizePayPal(
      {
        id: "REF-SPLIT",
        supplementary_data: { related_ids: { capture_id: "CAP-SPLIT" } },
      },
      { id: "WH-123456787", event_type: "PAYMENT.CAPTURE.REFUNDED" },
    );
    expect(captureWithOrder?.paymentRef).toBe("ORD-SPLIT");
    expect(refundWithCaptureOnly?.paymentRef).toBe("CAP-SPLIT");
  });

  test("Nota 06a §3 PayPal rejects WH-A/WH-1 and non-string anchor fields", async () => {
    const validMinId = await normalizePayPal({}, { id: "WH-12345678" });
    expect(validMinId?.externalId).toBe("WH-12345678");
    await expect(normalizePayPal({}, { id: "WH-A" })).rejects.toThrow();
    await expect(normalizePayPal({}, { id: "WH-1" })).rejects.toThrow();

    await expect(
      normalizePayPal({
        supplementary_data: { related_ids: { order_id: 42 } },
      }),
    ).rejects.toThrow(/order_id/);
    await expect(
      normalizePayPal({
        supplementary_data: { related_ids: { authorization_id: 42 } },
      }),
    ).rejects.toThrow(/authorization_id/);
    await expect(
      normalizePayPal({
        supplementary_data: { related_ids: { capture_id: true } },
      }),
    ).rejects.toThrow(/capture_id/);
    await expect(
      normalizePayPal({
        id: 12345,
        supplementary_data: undefined,
      }),
    ).rejects.toThrow(/resource\.id/);
    await expect(
      normalizePayPal(
        {
          dispute_id: "PP-D-1",
          disputed_transactions: [{ seller_transaction_id: 99 }],
        },
        { event_type: "CUSTOMER.DISPUTE.CREATED" },
      ),
    ).rejects.toThrow(/seller_transaction_id/);
  });

  test("Adyen and PayPal reject impossible calendar dates and pre-2010 instants", async () => {
    for (const badDate of [
      "2026-02-30T00:00:00Z",
      "2026-02-29T00:00:00Z",
      "1970-01-01T00:00:00Z",
      "2009-12-31T23:59:59Z",
    ]) {
      expect(() => normalizeAdyen({ eventDate: badDate })).toThrow();
      await expect(
        normalizePayPal({}, { create_time: badDate }),
      ).rejects.toThrow();
    }

    for (const goodDate of [
      "2024-02-29T00:00:00Z",
      "2026-02-28T00:00:00Z",
      "2010-01-01T00:00:00Z",
    ]) {
      expect(
        normalizeAdyen({ eventDate: goodDate })?.occurredAt.toISOString(),
      ).toBe(goodDate.replace("Z", ".000Z"));
      expect(
        (
          await normalizePayPal({}, { create_time: goodDate })
        )?.occurredAt.toISOString(),
      ).toBe(goodDate.replace("Z", ".000Z"));
    }
  });

  test("Nota 06b F17b and F17d: 200-cutoff tie-break by connectionId and UTF-8 byte order", () => {
    const base = Array.from({ length: 199 }, (_, i) => ({
      tenantId: "demo-tenant",
      connectionId: "con_0000000000000000",
      provider: "adyen" as const,
      paymentRef: "P_F17B",
      externalId: `e_${String(i).padStart(3, "0")}`,
      type: "payment.captured" as const,
      providerType: "CAPTURE",
      typeRank: 21,
      occurredAt: new Date(receivedAt.getTime() + i),
      data: { amountMinor: 1n, currency: "BRL", captureRef: `c_${i}` },
    }));
    const tieA = {
      tenantId: "demo-tenant",
      connectionId: "con_aaaaaaaaaaaaaaaa",
      provider: "adyen" as const,
      paymentRef: "P_F17B",
      externalId: "tie_ext",
      type: "payment.captured" as const,
      providerType: "CAPTURE",
      typeRank: 21,
      occurredAt: new Date(receivedAt.getTime() + 500),
      data: { amountMinor: 1000n, currency: "BRL", captureRef: "c_tie_a" },
    };
    const tieB = {
      ...tieA,
      connectionId: "con_bbbbbbbbbbbbbbbb",
      data: { amountMinor: 1500n, currency: "BRL", captureRef: "c_tie_b" },
    };

    for (const order of [
      [...base, tieA, tieB],
      [...base, tieB, tieA],
      [tieB, ...base, tieA, tieB],
    ]) {
      const p = projectPayment(order);
      const r = referenceProject(order);
      expect(p).toEqual(r);
      expect(p.eventCount).toBe(201);
      expect(p.projectedEventCount).toBe(200);
      expect(p.capturedMinor).toBe(1199n);
      expect(p.anomalies).toEqual([
        { reason: "too_many_events", externalId: "tie_ext" },
      ]);
    }

    // F17d: U+E000 (UTF-8 EF 80 80) sorts BEFORE U+10000 (UTF-8 F0 90 80 80).
    const uE000 = {
      ...tieA,
      externalId: "\uE000",
      data: { amountMinor: 100n, currency: "BRL", captureRef: "ce" },
    };
    const u10000 = {
      ...tieA,
      externalId: "\u{10000}",
      data: { amountMinor: 200n, currency: "BRL", captureRef: "c1" },
    };
    for (const order of [
      [...base, u10000, uE000],
      [...base, uE000, u10000],
    ]) {
      const p = projectPayment(order);
      const r = referenceProject(order);
      expect(p).toEqual(r);
      expect(p.capturedMinor).toBe(299n); // 199 + 100 (U+E000 wins over U+10000)
      expect(p.anomalies).toEqual([
        { reason: "too_many_events", externalId: "\u{10000}" },
      ]);
    }
  });

  test("deduplicates display externalIds before trimming and sorts anomalies by triggering event K (incl. 202 vs 201 window)", () => {
    const make = (
      externalId: string,
      con = "a",
      deltaMs = 0,
      currency = "BRL",
      ref = externalId,
    ) => ({
      tenantId: "demo-tenant",
      connectionId: `con_${con.repeat(16)}`,
      provider: "adyen" as const,
      paymentRef: "X",
      externalId,
      type: "payment.captured" as const,
      providerType: "CAPTURE",
      typeRank: 21,
      occurredAt: new Date(receivedAt.getTime() + deltaMs),
      data: { amountMinor: 1000n, currency, captureRef: ref },
    });

    const x = make("X");
    const y = make("X", "b");
    const mix = [
      make("C"),
      make("X", "a", 1, "USD"),
      make("Y", "a", 2, "USD"),
      make("X", "b", 3, "BRL"),
    ];
    const distinctEvents = [
      ...Array.from({ length: 21 }, (_, i) =>
        make("X", String.fromCharCode(97 + i), i),
      ),
      make("Y", "a", 22, "BRL", "X"),
    ];

    for (const model of [projectPayment, referenceProject]) {
      const sameRef = model([x, y, x]);
      expect(sameRef.eventCount).toBe(2);
      expect(sameRef.capturedMinor).toBe(1000n);
      expect(sameRef.captures[0]?.externalIds).toEqual(["X"]);
      expect(sameRef.captures[0]?.externalIdsOmitted).toBe(0);

      const distinct = model(distinctEvents);
      expect(distinct.captures[0]?.externalIds).toEqual(["X", "Y"]);
      expect(distinct.captures[0]?.externalIdsOmitted).toBe(0);

      const anomOrdered = model(mix);
      expect(anomOrdered.anomalies.map((a) => a.externalId)).toEqual([
        "X",
        "Y",
      ]);
    }

    const extra = [
      ...mix.slice(0, 3),
      ...Array.from({ length: 198 }, (_, i) => make(`a${i}`, "a", i + 3)),
      make("X", "b", 205),
    ];
    const pureAll = projectPayment(extra);
    const dbWindow = projectPayment(extra.slice(0, 201), {
      totalEventCount: 202,
    });
    expect(pureAll.anomalies).toEqual(dbWindow.anomalies);
    expect(pureAll.anomalies).toEqual([
      { reason: "currency_mismatch", externalId: "X" },
      { reason: "currency_mismatch", externalId: "Y" },
      { reason: "too_many_events", externalId: "a197" },
    ]);
  });

  test("F17: identical first 4 K terms with different connectionId converge identically across permutations and duplication", () => {
    const eA = {
      tenantId: "demo-tenant",
      connectionId: "con_aaaaaaaaaaaaaaaa",
      provider: "adyen" as const,
      paymentRef: "P_F17",
      externalId: "8812345678901234:CAPTURE:true",
      type: "payment.captured" as const,
      providerType: "CAPTURE",
      typeRank: 21,
      occurredAt: receivedAt,
      data: { amountMinor: 1000n, currency: "BRL", captureRef: "C_SAME" },
    };
    const eB = {
      ...eA,
      connectionId: "con_bbbbbbbbbbbbbbbb",
      data: { amountMinor: 1500n, currency: "BRL", captureRef: "C_SAME" },
    };
    const pick = (doc: Record<string, unknown>) => {
      const out: Record<string, unknown> = {};
      for (const k of COMPARABLE_PAYMENT_KEYS) {
        out[k] = doc[k];
      }
      return out;
    };

    const permutations = [
      [eA, eB],
      [eB, eA],
      [eB, eA, eB, eA],
    ];
    const baseline = pick(
      projectPayment(permutations[0] as (typeof eA)[]) as unknown as Record<
        string,
        unknown
      >,
    );
    expect(baseline.eventCount).toBe(2);
    // con_bbbb... sorts after con_aaaa..., so last dominant value is 1500n with amount_conflict.
    expect(baseline.capturedMinor).toBe(1500n);
    expect(baseline.anomalies).toEqual([
      { reason: "amount_conflict", externalId: eA.externalId },
    ]);
    for (const perm of permutations) {
      expect(
        pick(projectPayment(perm) as unknown as Record<string, unknown>),
      ).toEqual(baseline);
      expect(referenceProject(perm)).toEqual(baseline);
    }
  });

  test("migration 0500 defines by_payment_k ending with connectionId", () => {
    expect(Object.keys(byPaymentKKeys)).toEqual([
      "tenantId",
      "provider",
      "paymentRef",
      "occurredAt",
      "typeRank",
      "providerType",
      "externalId",
      "connectionId",
    ]);
  });

  test("zeroes all amounts when payment currency is null in both projector and reference model", () => {
    const ev = {
      tenantId: "demo-tenant",
      connectionId: "con_aaaaaaaaaaaaaaaa",
      provider: "adyen" as const,
      paymentRef: "P_NOCUR",
      externalId: "cap_1:CAPTURE:true",
      type: "payment.captured" as const,
      providerType: "CAPTURE",
      typeRank: 21,
      occurredAt: receivedAt,
      data: { amountMinor: 1000n, currency: null, captureRef: "cap_1" },
    };
    const projected = projectPayment([ev]);
    const reference = referenceProject([ev]);
    for (const result of [projected, reference]) {
      expect(result.currency).toBeNull();
      expect(result.capturedMinor).toBe(0n);
      expect(result.netMinor).toBe(0n);
      expect(result.captures[0]?.amountMinor).toBe(0n);
      expect(result.state).toBe("pending");
    }
  });

  test("keeps distinct events from two connections sharing the same externalId in any order", () => {
    const c1 = {
      tenantId: "demo-tenant",
      connectionId: "con_aaaaaaaaaaaaaaaa",
      provider: "adyen" as const,
      paymentRef: "P_SHARED",
      externalId: "8812345678901234:CAPTURE:true",
      type: "payment.captured" as const,
      providerType: "CAPTURE",
      typeRank: 21,
      occurredAt: receivedAt,
      data: { amountMinor: 1000n, currency: "BRL", captureRef: "C1" },
    };
    const c2 = {
      ...c1,
      connectionId: "con_bbbbbbbbbbbbbbbb",
      occurredAt: new Date(receivedAt.getTime() + 1000),
      data: { amountMinor: 200n, currency: "BRL", captureRef: "C2" },
    };
    for (const list of [
      [c1, c2],
      [c2, c1],
    ]) {
      const p = projectPayment(list);
      const r = referenceProject(list);
      expect(p.eventCount).toBe(2);
      expect(p.capturedMinor).toBe(1200n);
      expect(r.eventCount).toBe(2);
      expect(r.capturedMinor).toBe(1200n);
    }
  });

  test("refuses BSON Long wraparound when aggregate exceeds signed int64 max", () => {
    const huge = [1, 2].map((i) => ({
      tenantId: "demo-tenant",
      connectionId: "con_aaaaaaaaaaaaaaaa",
      provider: "adyen" as const,
      paymentRef: "P_HUGE",
      externalId: `XL${i}:CAPTURE:true`,
      type: "payment.captured" as const,
      providerType: "CAPTURE",
      typeRank: 21,
      occurredAt: receivedAt,
      data: {
        amountMinor: MAX_BSON_LONG,
        currency: "BRL",
        captureRef: `XL${i}`,
      },
    }));
    const projection = projectPayment(huge);
    expect(projection.netMinor).toBe(MAX_BSON_LONG * 2n);
    expect(() => toPaymentDocumentFields(projection, receivedAt)).toThrow(
      RangeError,
    );
  });

  test("applyGatewayEvents derives duplicate eventId/externalId from same doc and refuses unverified discard", async () => {
    const baseEvent = {
      provider: "adyen" as const,
      type: "payment.captured" as const,
      providerType: "CAPTURE",
      typeRank: 21,
      occurredAt: receivedAt,
      paymentRef: "P_LOTES",
    };
    const cap = (externalId: string, amount: number) => ({
      ...baseEvent,
      externalId,
      data: {
        amountMinor: BigInt(amount),
        currency: "BRL",
        captureRef: externalId,
      },
    });
    const oldEvt = cap("old", 300);
    const aEvt = cap("a", 100);
    const bEvt = cap("b", 500);
    const againEvt = cap("a", 900);

    const makeDouble = (opts: {
      reverse?: boolean;
      missing?: boolean;
      omitKeyValue?: boolean;
    }) => {
      type Doc = Record<string, unknown>;
      let state: Record<string, Doc[]> = {
        events: [],
        deliveries: [],
        raw_payloads: [],
        payments: [],
      };
      let draft: Record<string, Doc[]> | null = null;
      let attempts = 0;

      const session = {
        startTransaction() {
          draft = Object.fromEntries(
            Object.entries(state).map(([k, v]) => [k, v.slice()]),
          );
        },
        inTransaction() {
          return draft !== null;
        },
        async commitTransaction() {
          if (draft) {
            state = draft;
            draft = null;
          }
        },
        async abortTransaction() {
          draft = null;
        },
        async endSession() {
          expect(draft).toBeNull();
        },
      };

      const client = {
        startSession() {
          attempts += 1;
          return session;
        },
      } as unknown as MongoClient;

      const db = {
        collection(name: string) {
          const cursor = {
            sort() {
              return cursor;
            },
            limit() {
              return cursor;
            },
            async toArray() {
              if (name === "endpoints") {
                return [{ _id: "ep_1", eventTypes: ["payment.captured"] }];
              }
              return draft ? draft.events : [];
            },
          };
          return {
            async insertOne(doc: Doc) {
              if (!draft) {
                throw new Error("Expected active transaction");
              }
              if (
                name === "events" &&
                draft.events?.some((x) => x.externalId === doc.externalId)
              ) {
                const details: Record<string, unknown> = {
                  message: "synthetic",
                  code: 11000,
                  keyPattern: {
                    tenantId: 1,
                    connectionId: 1,
                    externalId: 1,
                  },
                };
                if (!opts.missing && !opts.omitKeyValue) {
                  details.keyValue = { externalId: doc.externalId };
                }
                throw new MongoServerError(details);
              }
              draft[name]?.push(doc);
            },
            async updateOne(_filter: Doc, update: { $set: Doc }) {
              if (draft && name === "payments") {
                draft.payments = [update.$set];
              }
            },
            find(filter: Doc, options?: { session?: unknown }) {
              if (!options?.session) {
                const wanted = (filter.externalId as { $in: string[] }).$in;
                let docs = (state.events ?? []).filter((doc) =>
                  wanted.includes(doc.externalId as string),
                );
                if (opts.reverse) {
                  docs = docs.slice().reverse();
                }
                if (opts.missing) {
                  docs = [];
                }
                return { toArray: async () => docs };
              }
              return cursor;
            },
            async countDocuments() {
              return draft?.events?.length ?? 0;
            },
          };
        },
      } as unknown as Db;

      const run = (events: ReturnType<typeof cap>[]) =>
        applyGatewayEvents(db, client, {
          tenantId: "demo-tenant",
          connectionId: "con_aaaaaaaaaaaaaaaa",
          events,
          receivedAt,
          contentType: "application/json",
          rawBody: Buffer.from("{}"),
        });

      return { run, state: () => state, attempts: () => attempts };
    };

    const batches = [
      [oldEvt, aEvt, bEvt, againEvt],
      [aEvt, oldEvt, bEvt, againEvt],
      [aEvt, bEvt, oldEvt, againEvt],
      [aEvt, bEvt, againEvt, oldEvt],
    ];
    for (const opts of [
      {},
      { reverse: true },
      { omitKeyValue: true, reverse: true },
    ]) {
      for (const batch of batches) {
        const env = makeDouble(opts);
        await env.run([oldEvt]);
        const res = await env.run(batch);
        expect(res.status).toBe("accepted");
        const replay = await env.run(batch);
        expect(replay.status).toBe("duplicate");
        if (replay.status === "duplicate") {
          const owner = env
            .state()
            .events?.find(
              (doc) => (doc._id as ObjectId).toHexString() === replay.eventId,
            );
          expect(owner?.externalId).toBe(replay.externalId);
        }
        expect(env.state().events?.map((doc) => doc.externalId)).toEqual([
          "old",
          "a",
          "b",
        ]);
        expect(env.state().deliveries).toHaveLength(3);
      }
    }

    // E11000 without keyValue and empty readback must never drop unverified events.
    const envMissing = makeDouble({ missing: true });
    await envMissing.run([oldEvt]);
    const beforeAttempts = envMissing.attempts();
    const unverified = await envMissing.run([aEvt, oldEvt, bEvt]);
    expect(unverified.status).toBe("retry_later");
    expect(envMissing.attempts() - beforeAttempts).toBe(
      MAX_TRANSIENT_TX_RETRIES,
    );
    expect(envMissing.state().events?.map((doc) => doc.externalId)).toEqual([
      "old",
    ]);
  });
});
