import { Binary, Int32, type MongoClient } from "mongodb";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { up } from "../../migrations/0001-collections.ts";
import { up as up500 } from "../../migrations/0500-by-payment-k.ts";
import { createMongoClient } from "../../src/db/client.ts";
import { applyGatewayEvents } from "../../src/db/payments.ts";
import { unsupportedNotification } from "../../src/gateways/gateway.ts";

const mongoUri = process.env.MONGODB_URI;

describe.skipIf(!mongoUri)(
  "F16: provider.unsupported audit-only (real rs0)",
  () => {
    let client: MongoClient;
    const dbName = `hub_unsup_${Date.now()}`;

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

    test("validator rejects provider.unsupported in endpoints.eventTypes and runtime skips even legacy DB row", async () => {
      const db = client.db(dbName);
      const now = new Date("2026-12-26T15:30:00Z");
      const secret = {
        id: "sec1",
        keyVersion: "v1",
        iv: new Binary(Buffer.alloc(12, 1)),
        ciphertext: new Binary(Buffer.alloc(32, 2)),
        tag: new Binary(Buffer.alloc(16, 3)),
        createdAt: now,
        expiresAt: null,
      };

      type EndpointDoc = { _id: string; [key: string]: unknown };
      const endpoints = db.collection<EndpointDoc>("endpoints");

      // 1. $jsonSchema blocks subscribing to provider.unsupported
      await expect(
        endpoints.insertOne({
          _id: `end_${"a".repeat(16)}`,
          tenantId: "demo-tenant",
          url: "https://example.test/hook",
          status: "active",
          disabledReason: null,
          secrets: [secret],
          eventTypes: ["provider.unsupported"],
          version: new Int32(1),
          createdAt: now,
          updatedAt: now,
        }),
      ).rejects.toMatchObject({ code: 121 });

      // 2. Legacy endpoint row bypassing validator still receives 0 deliveries
      await endpoints.insertOne(
        {
          _id: `end_${"b".repeat(16)}`,
          tenantId: "demo-tenant",
          url: "https://example.test/hook",
          status: "active",
          disabledReason: null,
          secrets: [secret],
          eventTypes: ["payment.captured", "provider.unsupported"],
          version: new Int32(1),
          createdAt: now,
          updatedAt: now,
        },
        { bypassDocumentValidation: true },
      );

      const unsupported = unsupportedNotification({
        provider: "adyen",
        externalId: "psp_u1:SECOND_CHARGEBACK:true",
        providerType: "SECOND_CHARGEBACK",
        occurredAt: now,
        paymentRef: "pay_unsup_1",
      });

      const first = await applyGatewayEvents(db, client, {
        tenantId: "demo-tenant",
        connectionId: `con_${"u".repeat(16)}`,
        rawBody: Buffer.from('{"eventCode":"SECOND_CHARGEBACK"}'),
        contentType: "application/json",
        receivedAt: now,
        events: [unsupported],
      });
      expect(first.status).toBe("accepted");
      if (first.status === "accepted") {
        expect(first.effect).toBe("none");
        expect(first.deliveryCount).toBe(0);
      }

      const dup = await applyGatewayEvents(db, client, {
        tenantId: "demo-tenant",
        connectionId: `con_${"u".repeat(16)}`,
        rawBody: Buffer.from('{"eventCode":"SECOND_CHARGEBACK"}'),
        contentType: "application/json",
        receivedAt: now,
        events: [unsupported],
      });
      expect(dup.status).toBe("duplicate");

      expect(
        await db.collection("events").countDocuments({
          tenantId: "demo-tenant",
          type: "provider.unsupported",
        }),
      ).toBe(1);
      expect(
        await db.collection("deliveries").countDocuments({
          tenantId: "demo-tenant",
        }),
      ).toBe(0);
      expect(
        await db.collection("payments").countDocuments({
          tenantId: "demo-tenant",
          paymentRef: "pay_unsup_1",
        }),
      ).toBe(0);
    });
  },
);
