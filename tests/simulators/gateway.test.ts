import { expect, test } from "vitest";
import {
  createFakeGateway,
  type FakePayment,
} from "../../src/simulators/gateway.ts";

const from = "2026-01-01T00:00:00.000Z";
const to = "2026-01-01T00:00:01.000Z";
const payment: FakePayment = {
  paymentRef: "Z",
  amountMinor: 0,
  currency: "JPY",
  status: "captured",
  provider: "adyen",
  tenantId: "tenant",
  connectionId: "conn",
  occurredAt: from,
};
const window = { connectionId: "conn", from, to };

test("lists [from,to) for one connection in UTF-8 byte order", () => {
  const gateway = createFakeGateway([
    {
      ...payment,
      paymentRef: "a",
      amountMinor: 1_000_000_000_000,
      currency: "BHD",
    },
    payment,
    {
      ...payment,
      paymentRef: "earlier",
      occurredAt: "2025-12-31T23:59:59.999Z",
    },
    { ...payment, paymentRef: "é", occurredAt: "2026-01-01T00:00:00.999Z" },
    { ...payment, paymentRef: "later", occurredAt: to },
    { ...payment, paymentRef: "other", connectionId: "other" },
  ]);
  expect(gateway.list(window).map((p) => p.paymentRef)).toEqual([
    "Z",
    "a",
    "é",
  ]);
  expect(gateway.list({ ...window, from: to })).toEqual([]);
});

test.each([
  { paymentRef: "" },
  { paymentRef: "x".repeat(256) },
  { paymentRef: "bad\n" },
  { amountMinor: -1 },
  { amountMinor: 0.5 },
  { amountMinor: 1_000_000_000_001 },
  { currency: "ZZZ" },
  { currency: "brl" },
  { currency: "BR" },
  { status: "unknown" },
  { provider: "unknown" },
  { tenantId: "" },
  { connectionId: "" },
  { occurredAt: "invalid" },
])("rejects invalid payment %j", (invalid) => {
  expect(() =>
    createFakeGateway([{ ...payment, ...invalid } as FakePayment]),
  ).toThrow();
});
test("rejects duplicate references", () => {
  expect(() => createFakeGateway([payment, payment])).toThrow();
});
test.each([
  { connectionId: "" },
  { from: "invalid" },
  { to: "invalid" },
  { from: to, to: from },
])("rejects invalid window %j", (invalid) => {
  expect(() =>
    createFakeGateway([payment]).list({ ...window, ...invalid }),
  ).toThrow();
});
