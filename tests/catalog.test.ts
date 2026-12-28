import { expect, test } from "vitest";
import {
  endpointCanDeliver,
  endpointEventTypes,
  eventTypeRank,
  eventTypes,
  paymentStates,
} from "../src/domain/catalog.ts";

test("every event type has a rank from 10 to 90", () => {
  expect(eventTypes).toHaveLength(15);
  for (const type of eventTypes) {
    const rank = eventTypeRank[type];
    expect(rank).toBeGreaterThanOrEqual(10);
    expect(rank).toBeLessThanOrEqual(90);
  }
  expect(eventTypeRank["provider.unsupported"]).toBe(90);
  expect(eventTypeRank["payment.authorized"]).toBe(10);
});

test("endpoints cannot subscribe to provider.unsupported", () => {
  expect(endpointEventTypes).toHaveLength(14);
  expect(endpointEventTypes).not.toContain("provider.unsupported");
  expect(endpointCanDeliver("provider.unsupported")).toBe(false);
  expect(endpointCanDeliver("payment.captured")).toBe(true);
});

test("payments have nine states", () => {
  expect(paymentStates).toEqual([
    "pending",
    "authorized",
    "failed",
    "voided",
    "captured",
    "partially_refunded",
    "refunded",
    "disputed",
    "charged_back",
  ]);
});
