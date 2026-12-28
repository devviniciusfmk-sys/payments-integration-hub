import { expect, test } from "vitest";
import { verifyTotals } from "../scripts/chaos/totals.ts";

const run = "a".repeat(24);
const fixture = () =>
  Array.from({ length: 250 }, (_, i) => ({
    paymentRef: `pi_${run}${String(i).padStart(4, "0")}`,
    currency: "USD",
    capturedMinor: "1600",
  }));

test("checks every payment and the exact captured amount", () => {
  expect(verifyTotals(fixture(), run)).toEqual({
    payments: 250,
    capturedMinor: "400000",
  });
});

test("rejects a missing payment and a substituted payment", () => {
  const missing = fixture();
  missing.pop();
  expect(() => verifyTotals(missing, run)).toThrow();
  const duplicate = fixture();
  duplicate[0] = duplicate[1];
  expect(() => verifyTotals(duplicate, run)).toThrow();
});

test("rejects offsetting errors even if the grand total is unchanged", () => {
  const rows = fixture();
  rows[0].capturedMinor = "1599";
  rows[1].capturedMinor = "1601";
  expect(() => verifyTotals(rows, run)).toThrow();
});
