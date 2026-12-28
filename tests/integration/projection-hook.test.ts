import { Int32, Long, type MongoClient, ObjectId } from "mongodb";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { up } from "../../migrations/0001-collections.ts";
import { up as up500 } from "../../migrations/0500-by-payment-k.ts";
import { createMongoClient } from "../../src/db/client.ts";
import {
  createMongoPaymentProjector,
  type PaymentProjector,
} from "../../src/db/payments.ts";

const mongoUri = process.env.MONGODB_URI;

describe.skipIf(!mongoUri)(
  "Nota 03 PaymentProjector hook integration (real rs0)",
  () => {
    let client: MongoClient;
    const dbName = `hub_hook_${Date.now()}`;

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

    test("projects payment inside caller transaction and rolls back together on error", async () => {
      const db = client.db(dbName);
      const now = new Date("2026-12-26T15:30:00Z");
      const realProjector: PaymentProjector = createMongoPaymentProjector(
        db,
        () => now,
      );

      // Simulate block A's transaction calling the injected projector
      let sawActiveTx = false;
      const wrappedProjector: PaymentProjector = {
        async projectPayment(session, key) {
          sawActiveTx = session.inTransaction();
          await realProjector.projectPayment(session, key);
        },
      };

      const session = client.startSession();
      try {
        await session.withTransaction(async () => {
          await db.collection("events").insertOne(
            {
              tenantId: "demo-tenant",
              connectionId: `con_${"h".repeat(16)}`,
              provider: "stripe",
              externalId: "evt_hook_1",
              type: "payment.captured",
              providerType: "charge.captured",
              typeRank: new Int32(21),
              occurredAt: now,
              receivedAt: now,
              paymentRef: "pay_hook_1",
              data: {
                amountMinor: Long.fromNumber(4200),
                currency: "USD",
                captureRef: "ch_hook_1",
              },
              rawPayloadId: new ObjectId(),
            },
            { session },
          );
          await wrappedProjector.projectPayment(session, {
            tenantId: "demo-tenant",
            provider: "stripe",
            paymentRef: "pay_hook_1",
          });
        });
      } finally {
        await session.endSession();
      }

      expect(sawActiveTx).toBe(true);
      const payment = await db.collection("payments").findOne({
        tenantId: "demo-tenant",
        provider: "stripe",
        paymentRef: "pay_hook_1",
      });
      expect(payment?.state).toBe("captured");
      const captured = payment?.capturedMinor;
      expect(
        captured instanceof Long ? captured.toBigInt() : BigInt(captured),
      ).toBe(4200n);
      expect(payment?.stateVersion).toBe(1);

      // Failing projector aborts the entire transaction (event + payment rolled back)
      const failSession = client.startSession();
      try {
        await expect(
          failSession.withTransaction(async () => {
            await db.collection("events").insertOne(
              {
                tenantId: "demo-tenant",
                connectionId: `con_${"h".repeat(16)}`,
                provider: "stripe",
                externalId: "evt_hook_rollback",
                type: "payment.captured",
                providerType: "charge.captured",
                typeRank: new Int32(21),
                occurredAt: now,
                receivedAt: now,
                paymentRef: "pay_hook_rollback",
                data: {
                  amountMinor: Long.fromNumber(1000),
                  currency: "USD",
                  captureRef: "ch_rb",
                },
                rawPayloadId: new ObjectId(),
              },
              { session: failSession },
            );
            await realProjector.projectPayment(failSession, {
              tenantId: "demo-tenant",
              provider: "invalid-provider",
              paymentRef: "pay_hook_rollback",
            });
          }),
        ).rejects.toThrow(/Unsupported payment provider/);
      } finally {
        await failSession.endSession();
      }

      expect(
        await db.collection("events").countDocuments({
          externalId: "evt_hook_rollback",
        }),
      ).toBe(0);
      expect(
        await db.collection("payments").countDocuments({
          paymentRef: "pay_hook_rollback",
        }),
      ).toBe(0);
    });
  },
);
