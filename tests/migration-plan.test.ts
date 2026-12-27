import { expect, test } from "vitest";
import {
  collectionValidators,
  indexPlan,
} from "../migrations/0001-collections.ts";

test("by_payment orders the canonical key", () => {
  const index = indexPlan.find((item) => item.name === "by_payment");
  expect(Object.keys(index?.keys ?? {})).toEqual([
    "tenantId",
    "provider",
    "paymentRef",
    "occurredAt",
    "typeRank",
    "providerType",
    "externalId",
  ]);
});

test("ttl stays off the durable collections", () => {
  const ttl = indexPlan.filter((item) => item.expireAfterSeconds !== undefined);
  expect(ttl.map((item) => item.collection).sort()).toEqual([
    "idempotency_keys",
    "raw_payloads",
  ]);
});

test("endpoint event types exclude provider.unsupported", () => {
  const encoded = JSON.stringify(collectionValidators.endpoints);
  expect(encoded).not.toContain("provider.unsupported");
  expect(encoded).toContain("payment.captured");
  const events = JSON.stringify(collectionValidators.events);
  expect(events).toContain("provider.unsupported");
  expect(events).toContain("typeRank");
  const payments = JSON.stringify(collectionValidators.payments);
  expect(payments).toContain("externalIds");
  expect(payments).not.toContain("eventIds");
  expect(payments).toContain("amount_conflict");
  expect(payments).toContain("currencyConflict");
  expect(payments).toContain("projectedEventCount");
  expect(payments).not.toContain("createdAt");
  const objectIdCollections = [
    "events",
    "raw_payloads",
    "payments",
    "deliveries",
    "delivery_attempts",
    "discrepancies",
    "idempotency_keys",
  ];
  for (const name of objectIdCollections) {
    expect(JSON.stringify(collectionValidators[name])).toContain(
      '"bsonType":"objectId"',
    );
  }
  const tokens = JSON.stringify(collectionValidators.change_stream_tokens);
  expect(tokens).toContain('"_id"');
  expect(tokens).toContain('"maxLength":64');
  expect(JSON.stringify(collectionValidators.raw_payloads)).toContain("262144");
});
