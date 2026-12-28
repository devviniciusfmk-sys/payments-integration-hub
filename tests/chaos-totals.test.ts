import { type Db, Long } from "mongodb";
import { expect, test } from "vitest";
import { verifyCollectedTotals } from "../scripts/chaos/collect-totals.ts";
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

test("collection and verification fail closed on a duplicate or divergent amount", async () => {
  const env = {
    NODE_ENV: "test",
    CHAOS_ENABLED: "1",
    COMPOSE_PROJECT_NAME: `hubchaos-${run}`,
    MONGODB_URI: "mongodb://mongo:27017/?replicaSet=rs0",
    MONGODB_DB: "hub_chaos",
  };
  const fakeDb = (rows: ReturnType<typeof fixture>) =>
    ({
      databaseName: "hub_chaos",
      collection: () => ({
        find: () => ({
          limit: () => ({
            toArray: async () =>
              rows.map((row) => ({
                ...row,
                capturedMinor: Long.fromString(row.capturedMinor),
              })),
          }),
        }),
      }),
    }) as unknown as Db;
  await expect(
    verifyCollectedTotals(fakeDb(fixture()), env, run),
  ).resolves.toEqual({
    payments: 250,
    capturedMinor: "400000",
  });
  const duplicate = fixture();
  duplicate[0] = duplicate[1];
  await expect(
    verifyCollectedTotals(fakeDb(duplicate), env, run),
  ).rejects.toThrow();
  const divergent = fixture();
  divergent[0].capturedMinor = "1599";
  await expect(
    verifyCollectedTotals(fakeDb(divergent), env, run),
  ).rejects.toThrow();
  await expect(
    verifyCollectedTotals(
      fakeDb(fixture()),
      { ...env, COMPOSE_PROJECT_NAME: "hubchaos-other" },
      run,
    ),
  ).rejects.toThrow();
});
