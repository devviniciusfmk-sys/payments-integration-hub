import { type ClientSession, type Db, Int32, MongoServerError } from "mongodb";
import { describe, expect, test } from "vitest";
import { createMongoPaymentProjector } from "../../src/db/payments.ts";

describe("Nota 05 createMongoPaymentProjector error propagation", () => {
  test("propagates uniq_payment E11000 without adding TransientTransactionError or opening its own session", async () => {
    const now = new Date("2026-12-26T15:35:00Z");
    const dupError = new MongoServerError({
      message:
        "E11000 duplicate key error collection: db.payments index: uniq_payment",
      code: 11000,
      keyPattern: { tenantId: 1, provider: 1, paymentRef: 1 },
      keyValue: {
        tenantId: "demo-tenant",
        provider: "stripe",
        paymentRef: "pay_dup_1",
      },
    });

    const seenSessions: unknown[] = [];
    const fakeSession = {
      inTransaction: () => true,
    } as unknown as ClientSession;

    const fakeEventDoc = {
      tenantId: "demo-tenant",
      provider: "stripe",
      paymentRef: "pay_dup_1",
      externalId: "evt_dup_1",
      type: "payment.captured",
      providerType: "charge.captured",
      typeRank: new Int32(21),
      occurredAt: now,
      data: {
        amountMinor: 1000,
        currency: "USD",
        captureRef: "ch_dup_1",
      },
    };

    const fakeDb = {
      client: {
        startSession() {
          throw new Error("projector must not open its own session");
        },
      },
      collection(name: string) {
        if (name === "events") {
          return {
            find(_filter: unknown, opts?: { session?: unknown }) {
              seenSessions.push(opts?.session);
              return {
                sort() {
                  return this;
                },
                limit() {
                  return this;
                },
                async toArray() {
                  return [fakeEventDoc];
                },
              };
            },
            async countDocuments(
              _filter: unknown,
              opts?: { session?: unknown },
            ) {
              seenSessions.push(opts?.session);
              return 1;
            },
          };
        }
        if (name === "payments") {
          return {
            async updateOne(
              _filter: unknown,
              _update: unknown,
              opts?: { session?: unknown },
            ) {
              seenSessions.push(opts?.session);
              throw dupError;
            },
          };
        }
        throw new Error(`unexpected collection: ${name}`);
      },
    } as unknown as Db;

    const projector = createMongoPaymentProjector(fakeDb, () => now);
    let caught: unknown;
    try {
      await projector.projectPayment(fakeSession, {
        tenantId: "demo-tenant",
        provider: "stripe",
        paymentRef: "pay_dup_1",
      });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBe(dupError);
    expect(caught).toBeInstanceOf(MongoServerError);
    expect((caught as MongoServerError).code).toBe(11000);
    expect(
      (caught as MongoServerError).hasErrorLabel("TransientTransactionError"),
    ).toBe(false);
    expect(seenSessions).toEqual([fakeSession, fakeSession, fakeSession]);
  });
});
