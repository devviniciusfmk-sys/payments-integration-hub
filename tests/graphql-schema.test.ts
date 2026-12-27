import { printSchema } from "graphql";
import { expect, test } from "vitest";
import { schema } from "../src/graphql/schema.ts";

test("graphql schema exposes payments and hides unsupported on endpoints", () => {
  const printed = printSchema(schema);
  expect(printed).toContain("type Payment");
  expect(printed).toContain("PARTIALLY_REFUNDED");
  expect(printed).toContain("scalar Long");
  expect(printed).toContain("scalar CurrencyCode");
  expect(printed).toContain("scalar DateTime");
  expect(printed).toContain("currencyConflict");
  expect(printed).toContain("projectedEventCount");
  expect(printed).toContain("lastEventAt");
  expect(printed).toContain("capturesOmitted");
  expect(printed).toContain("anomaliesOmitted");
  expect(printed).toContain("paymentRef");
  expect(printed).toContain("type PaymentMovement");
  const endpoint =
    printed.match(/enum EndpointEventType \{[^}]+\}/s)?.[0] ?? "";
  expect(endpoint).not.toContain("PROVIDER_UNSUPPORTED");
  const events = printed.match(/enum EventType \{[^}]+\}/s)?.[0] ?? "";
  expect(events).toContain("PROVIDER_UNSUPPORTED");
  expect(events).toContain("PAYMENT_AUTHORIZED");
});
