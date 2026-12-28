import { Long } from "mongodb";
import { expect, test } from "vitest";
import { compare, type Projection } from "../src/reconciliation/compare.ts";
import {
  type FakePayment,
  fakePaymentSchema,
  fileGateway,
} from "../src/reconciliation/gateway.ts";

const occurredAt = "2026-01-01T00:00:00.000Z";
const item: FakePayment = {
  tenantId: "demo-tenant",
  provider: "stripe",
  connectionId: "con_0123456789abcdef",
  paymentRef: "pay_demo",
  status: "captured",
  currency: "USD",
  amountMinor: 1,
  occurredAt,
};
const hub: Projection = {
  paymentRef: item.paymentRef,
  capturedMinor: Long.fromString("9007199254740993"),
  currency: "USD",
  currencyConflict: false,
  state: "captured",
  lastEventAt: new Date(occurredAt),
};

test("compares projected money as Longs and never rounds the hub value", () => {
  const [difference] = compare("stripe", item, hub);
  expect(difference.kind).toBe("amount_mismatch");
  expect(difference.found.amountMinor.toString()).toBe("9007199254740993");
  expect(difference.expected.amountMinor.toString()).toBe("1");
});
test("compares only state before capture", () => {
  expect(
    compare("stripe", { ...item, status: "authorized" }, hub).map(
      ({ kind }) => kind,
    ),
  ).toEqual(["status_mismatch"]);
});
test("compares charged-back amounts and compares currency independently before capture", () => {
  const kinds = (gateway: FakePayment, projection: Projection) =>
    compare("stripe", gateway, projection).map(({ kind }) => kind);
  const charged = { ...item, status: "charged_back" as const };
  expect(kinds(charged, { ...hub, state: "charged_back" })).toEqual([
    "amount_mismatch",
  ]);
  const authorized = { ...item, status: "authorized" as const };
  const early = { ...hub, state: "authorized" as const };
  expect(kinds(authorized, { ...early, currency: null })).toEqual([]);
  expect(kinds(authorized, { ...early, currency: "BRL" })).toEqual([
    "amount_mismatch",
  ]);
  expect(
    kinds(authorized, { ...early, currencyConflict: true, currency: null }),
  ).toEqual(["amount_mismatch"]);
});
test("requires frozen currency, supported status, a valid timestamp, and integral minor units", () => {
  for (const field of [
    { currency: "ZZZ" },
    { status: "ok" },
    { occurredAt: "2026-02-30T00:00:00.000Z" },
    { amountMinor: 1.5 },
    { amountMinor: 1_000_000_000_001 },
    { amountMinor: -1 },
    { paymentRef: " " },
    { paymentRef: "bad\nref" },
    { connectionId: "remote" },
  ]) {
    expect(fakePaymentSchema.safeParse({ ...item, ...field }).success).toBe(
      false,
    );
  }
});
test("the file adapter returns only the connection and half-open time range requested", async () => {
  const source = fileGateway(
    JSON.stringify([
      item,
      {
        ...item,
        paymentRef: "outside",
        occurredAt: "2026-01-02T00:00:00.000Z",
      },
      { ...item, connectionId: "con_0000000000000000" },
    ]),
  );
  expect(
    await source.list({
      connectionId: item.connectionId,
      from: occurredAt,
      to: "2026-01-02T00:00:00.000Z",
    }),
  ).toEqual([item]);
});
