import assert from "node:assert/strict";
import test from "node:test";
import {
  type CollectionOptions,
  type Db,
  type Document,
  Long,
  MongoServerError,
} from "mongodb";
import { up as baseMigration } from "../../migrations/0001-collections.ts";
import {
  openDiscrepancy,
  openDiscrepancyIndex,
  up,
} from "../../migrations/0003-discrepancy-open-key.ts";
import {
  localReplicaUri,
  withFixtureDb,
} from "../../scripts/local-fixture-db.ts";
import {
  applyMigration,
  reconciliationMigrationReady,
} from "../../src/db/migrate.ts";
import type {
  FakePayment,
  Gateway,
  Scope,
} from "../../src/reconciliation/gateway.ts";
import { reconcile } from "../../src/reconciliation/run.ts";

const uri = localReplicaUri(process.env.H_TEST_MONGO_URI, "H_TEST_MONGO_URI");
const scope = { tenantId: "demo-hub", provider: "stripe" } as const;
const other = { tenantId: "demo-separate", provider: "stripe" } as const;
const adyen = { ...scope, provider: "adyen" } as const;
const start = new Date("2025-02-01T00:00:00Z");
const connectionId = (id: number) => `con_${String(id).padStart(16, "0")}`;
const cutoff = (n: number) => new Date(start.getTime() + n * 1000);
const isMongo = (code: number) => (error: unknown) =>
  error instanceof MongoServerError && error.code === code;

function payment(
  paymentRef: string,
  fields: Partial<FakePayment> = {},
): FakePayment {
  return {
    ...scope,
    connectionId: connectionId(1),
    paymentRef,
    amountMinor: 120,
    status: "captured",
    currency: "USD",
    occurredAt: start.toISOString(),
    ...fields,
  };
}
function gateway(...items: FakePayment[]): Gateway {
  return {
    list: ({ connectionId }) =>
      items.filter((item) => item.connectionId === connectionId),
  };
}
function project(db: Db, paymentRef: string, fields: Document = {}) {
  const amount = Long.fromNumber(120);
  return db.collection("payments").insertOne({
    ...scope,
    paymentRef,
    state: "captured",
    currency: "USD",
    currencyConflict: false,
    capturedMinor: amount,
    refundAppliedMinor: Long.ZERO,
    refundAwaitingCaptureMinor: Long.ZERO,
    chargebackAppliedMinor: Long.ZERO,
    netMinor: amount,
    captures: [],
    refunds: [],
    disputes: [],
    capturesOmitted: 0,
    refundsOmitted: 0,
    disputesOmitted: 0,
    anomalies: [],
    anomaliesOmitted: 0,
    eventCount: 1,
    projectedEventCount: 1,
    projectionVersion: 1,
    lastEventAt: start,
    stateVersion: 1,
    updatedAt: start,
    ...fields,
  });
}
function connect(db: Db, id: number, pair: Scope, status = "active") {
  return db.collection<Document & { _id: string }>("connections").insertOne({
    _id: connectionId(id),
    ...pair,
    status,
    signing: { secretRef: "STRIPE_FIXTURE_SECRET", toleranceSec: 300 },
    createdAt: start,
  });
}

test("migration leaves existing open duplicates and database metadata intact", async () => {
  await withFixtureDb(uri, "h_test", async (db) => {
    await baseMigration(db);
    const issues = db.collection("discrepancies");
    const row = {
      ...scope,
      paymentRef: "existing-duplicate",
      kind: "missing_in_hub",
      expected: {},
      found: {},
      detectedAt: start,
      resolvedAt: null,
    };
    // Model rows imported before the unique index, under a legacy validator.
    await issues.insertMany([{ ...row }, { ...row }], {
      bypassDocumentValidation: true,
    });
    const validator = () =>
      db.listCollections({ name: "discrepancies" }).next();
    const rows = () => issues.find().sort({ _id: 1 }).toArray();
    const before = await validator();
    const original = await rows();

    await assert.rejects(() => up(db), /duplicate open discrepancies/);
    assert.deepEqual(await validator(), before);
    assert.deepEqual(await rows(), original);
    assert.equal(original.length, 2);
    assert.equal(await issues.indexExists(openDiscrepancyIndex), false);
    assert.equal(
      await db.listCollections({ name: "reconciliation_runs" }).hasNext(),
      false,
    );
  });
});

test("reconciliation against MongoDB", async (t) => {
  await withFixtureDb(uri, "h_test", async (db) => {
    const issues = db.collection("discrepancies");
    const rows = () =>
      issues.find(scope, { promoteLongs: false }).sort({ _id: 1 }).toArray();
    const state = (paymentRef: string, kind: string) =>
      issues.findOne(
        { ...scope, paymentRef, kind, ...openDiscrepancy },
        { promoteLongs: false },
      );

    await t.test(
      "migration preserves old rows, enforces the partial unique key, and uses its index",
      async () => {
        await baseMigration(db);
        const old = {
          tenantId: scope.tenantId,
          paymentRef: "legacy",
          kind: "missing_in_hub",
          expected: {},
          found: {},
          detectedAt: start,
          resolvedAt: null,
        };
        const invalid = await issues.insertOne({ ...old });
        await assert.rejects(
          () => up(db),
          /open discrepancies without provider/,
        );
        assert.equal(
          (await issues.listIndexes().toArray()).some(
            ({ name }) => name === "uniq_open_discrepancy",
          ),
          false,
        );
        assert.equal(
          await db.listCollections({ name: "reconciliation_runs" }).hasNext(),
          false,
        );
        await assert.rejects(
          () => issues.insertOne({ ...old, provider: "stripe" }),
          isMongo(121),
        );
        await issues.deleteOne({ _id: invalid.insertedId });
        const legacy = await issues.insertOne({ ...old, resolvedAt: start });
        const env = { MONGODB_URI: uri, MONGODB_DB: db.databaseName };
        assert.equal(await applyMigration(env), 0);
        assert.equal(await applyMigration(env), 0);
        await up(db);
        assert.equal(await reconciliationMigrationReady(db), true);
        assert.equal(
          (await issues.findOne({ _id: legacy.insertedId }))?.provider,
          undefined,
        );
        const row = { ...old, ...scope, paymentRef: "migration" };
        await issues.insertOne({ ...row });
        await assert.rejects(
          () => issues.insertOne({ ...row }),
          isMongo(11000),
        );
        await issues.insertOne({ ...row, provider: "adyen" });
        await issues.insertOne({ ...row, resolvedAt: cutoff(1) });
        const explain = await issues
          .find(
            { ...scope, ...openDiscrepancy },
            { hint: "uniq_open_discrepancy" },
          )
          .explain("executionStats");
        const plan = JSON.stringify(explain.queryPlanner.winningPlan);
        assert.match(plan, /uniq_open_discrepancy/);
        assert.doesNotMatch(plan, /COLLSCAN/);
        await assert.rejects(
          () =>
            db
              .collection<Document & { _id: string }>("reconciliation_runs")
              .insertOne({
                _id: "invalid!",
                ...scope,
                asOf: start,
                updatedAt: start,
              }),
          isMongo(121),
        );
        await issues.deleteMany({ paymentRef: "migration" });
      },
    );

    await connect(db, 1, scope);
    await connect(db, 2, scope);
    await connect(db, 3, scope, "disabled");
    await connect(db, 4, other);
    await connect(db, 5, adyen);

    await project(db, "hub-only");
    await project(db, "both", {
      state: "refunded",
      capturedMinor: Long.fromNumber(130),
    });
    await project(db, "other-currency", { currency: "BRL" });
    await project(db, "null-currency", { currency: null });
    await project(db, "conflict-currency", { currencyConflict: true });
    await project(db, "authorized", { state: "authorized", currency: null });
    await project(db, "both", other);
    await project(db, "both", adyen);

    const original = await db
      .collection("payments")
      .find()
      .sort({ _id: 1 })
      .toArray();
    const snapshot = [
      payment("gateway-only", { connectionId: connectionId(3) }),
      payment("both"),
      payment("other-currency"),
      payment("null-currency"),
      payment("conflict-currency"),
      payment("authorized", { status: "authorized", amountMinor: 999 }),
    ];
    const initial = cutoff(2);
    await t.test(
      "opens both missing kinds, exact amount and state, and currency differences per tenant and provider",
      async () => {
        const calls: string[] = [];
        const data = gateway(...snapshot);
        const result = await reconcile(
          db,
          {
            list: (window) => {
              assert.equal(window.from, "1970-01-01T00:00:00.000Z");
              assert.equal(window.to, initial.toISOString());
              calls.push(window.connectionId);
              return data.list(window);
            },
          },
          scope,
          initial,
        );
        assert.deepEqual(calls, [
          connectionId(1),
          connectionId(2),
          connectionId(3),
        ]);
        assert.deepEqual(
          {
            scanned: result.scanned,
            opened: result.opened,
            updated: result.updated,
            resolved: result.resolved,
          },
          {
            scanned: 7,
            opened: 7,
            updated: 0,
            resolved: 0,
          },
        );
        assert.equal(
          (await state("gateway-only", "missing_in_hub"))?.expected
            .connectionId,
          connectionId(3),
        );
        assert.deepEqual(
          (await state("hub-only", "missing_in_gateway"))?.expected,
          {},
        );
        const money = await state("both", "amount_mismatch");
        assert.equal(money?.found.amountMinor.toString(), "130");
        assert.ok(Long.isLong(money?.expected.amountMinor));
        assert.equal(
          (await state("both", "status_mismatch"))?.found.state,
          "refunded",
        );
        for (const ref of [
          "other-currency",
          "null-currency",
          "conflict-currency",
        ]) {
          assert.ok(await state(ref, "amount_mismatch"), ref);
        }
        assert.equal(await issues.countDocuments(other), 0);
        assert.equal(await issues.countDocuments(adyen), 0);
        assert.equal(
          await issues.countDocuments({ provider: { $exists: false } }),
          1,
        );
        assert.equal(await state("authorized", "amount_mismatch"), null);
        assert.deepEqual(
          await db.collection("payments").find().sort({ _id: 1 }).toArray(),
          original,
        );
      },
    );

    await t.test(
      "updates only an open discrepancy, closes when corrected, and preserves history",
      async () => {
        const changed = snapshot.map((item) =>
          item.paymentRef === "both" ? { ...item, amountMinor: 130 } : item,
        );
        const first = await state("both", "amount_mismatch");
        const changedResult = await reconcile(
          db,
          gateway(...changed),
          scope,
          cutoff(3),
        );
        assert.equal(changedResult.resolved, 1);
        const closed = await issues.findOne({ _id: first?._id });
        assert.deepEqual(closed?.resolvedAt, cutoff(3));
        const updated = changed.map((item) =>
          item.paymentRef === "both"
            ? { ...item, amountMinor: 140, status: "failed" as const }
            : item,
        );
        const next = await reconcile(db, gateway(...updated), scope, cutoff(4));
        assert.equal(next.updated, 1);
        assert.deepEqual(
          (await state("both", "status_mismatch"))?.detectedAt,
          initial,
        );
        await reconcile(db, gateway(...snapshot), scope, cutoff(5));
        assert.notDeepEqual(
          (await state("both", "amount_mismatch"))?._id,
          first?._id,
        );
        assert.deepEqual(await issues.findOne({ _id: first?._id }), closed);
      },
    );

    await t.test(
      "a future projection neither opens nor resolves an existing discrepancy",
      async () => {
        await project(db, "gateway-only", { lastEventAt: cutoff(7) });
        await project(db, "future-match", { lastEventAt: cutoff(7) });
        const next = await reconcile(
          db,
          gateway(...snapshot, payment("future"), payment("future-match")),
          scope,
          cutoff(7),
        );
        assert.equal(next.aborted, false);
        assert.ok(await state("gateway-only", "missing_in_hub"));
        assert.ok(await state("future", "missing_in_hub"));
        assert.equal(
          await issues.countDocuments({ ...scope, paymentRef: "future-match" }),
          0,
        );
      },
    );

    await t.test(
      "tenant and provider mismatch, duplicate references, and an incomplete gateway do not write",
      async () => {
        const bads = [
          [
            gateway(payment("wrong", { tenantId: other.tenantId })),
            "tenant_mismatch",
          ],
          [
            gateway(payment("wrong", { provider: adyen.provider })),
            "provider_mismatch",
          ],
          [
            {
              list(window: Parameters<Gateway["list"]>[0]) {
                const first = gateway(payment("same"));
                const second = gateway(
                  payment("same", { connectionId: connectionId(2) }),
                );
                return (
                  window.connectionId === connectionId(1) ? first : second
                ).list(window);
              },
            },
            "duplicate_payment_ref",
          ],
          [
            {
              list({ connectionId }: { connectionId: string }) {
                if (connectionId === "con_0000000000000002")
                  throw Error("synthetic");
                return [];
              },
            },
            "gateway_error",
          ],
        ] as const;
        const invalids = [
          payment("wrong-connection", { connectionId: connectionId(2) }),
          payment("at-cutoff", { occurredAt: cutoff(8).toISOString() }),
          payment("before-from", { occurredAt: "1969-12-31T23:59:59.999Z" }),
          payment("invalid-item", { amountMinor: 1.5 }),
        ];
        const previous = await rows();
        const before = await db
          .collection("reconciliation_runs")
          .findOne(scope);
        for (const [source, reason] of bads) {
          assert.equal(
            (await reconcile(db, source, scope, cutoff(8))).reason,
            reason,
          );
        }
        for (const item of invalids) {
          const result = await reconcile(
            db,
            { list: () => [item] },
            scope,
            cutoff(8),
          );
          assert.equal(result.reason, "gateway_error");
        }
        assert.deepEqual(await rows(), previous);
        assert.deepEqual(
          await db.collection("reconciliation_runs").findOne(scope),
          before,
        );
      },
    );

    await t.test(
      "late and equal snapshots cannot reopen or overwrite, and competing runs serialize",
      async () => {
        let release = () => {};
        let arrived = () => {};
        const waiting = new Promise<void>((resolve) => {
          arrived = resolve;
        });
        const pending = new Promise<void>((resolve) => {
          release = resolve;
        });
        const older = reconcile(
          db,
          {
            async list() {
              arrived();
              await pending;
              return [];
            },
          },
          scope,
          cutoff(9),
        );
        await waiting;
        const latest = await reconcile(
          db,
          gateway(...snapshot),
          scope,
          cutoff(10),
        );
        const after = await rows();
        release();
        assert.equal(latest.aborted, false);
        assert.equal((await older).reason, "stale_snapshot");
        assert.equal(
          (await reconcile(db, gateway(), scope, cutoff(10))).reason,
          "stale_snapshot",
        );
        assert.deepEqual(await rows(), after);
        const concurrent = await Promise.all([
          reconcile(
            db,
            gateway(
              payment("fresh", {
                connectionId: connectionId(4),
                tenantId: other.tenantId,
              }),
            ),
            other,
            cutoff(11),
          ),
          reconcile(
            db,
            gateway(
              payment("fresh", {
                connectionId: connectionId(4),
                tenantId: other.tenantId,
              }),
            ),
            other,
            cutoff(11),
          ),
        ]);
        assert.equal(
          concurrent.filter((run) => run.reason === "stale_snapshot").length,
          1,
        );
        assert.equal(
          await issues.countDocuments({ ...other, paymentRef: "fresh" }),
          1,
        );
      },
    );

    await t.test(
      "earlier confirmation stays valid and a later confirmation becomes the final state",
      async () => {
        let release = () => {};
        let arrived = () => {};
        const waiting = new Promise<void>((resolve) => {
          arrived = resolve;
        });
        const pending = new Promise<void>((resolve) => {
          release = resolve;
        });
        const newer = reconcile(
          db,
          {
            async list() {
              arrived();
              await pending;
              return [];
            },
          },
          scope,
          cutoff(22),
        );
        await waiting;
        try {
          const older = await reconcile(
            db,
            gateway(...snapshot, payment("old-open")),
            scope,
            cutoff(21),
          );
          assert.equal(older.aborted, false);
          assert.ok(await state("old-open", "missing_in_hub"));
        } finally {
          release();
        }
        assert.equal((await newer).aborted, false);
        assert.equal(await state("old-open", "missing_in_hub"), null);
        assert.deepEqual(
          (await db.collection("reconciliation_runs").findOne(scope))?.asOf,
          cutoff(22),
        );
      },
    );

    const orders = ["equal", "newer-first", "older-first"] as const;
    for (const alreadyRun of [false, true]) {
      for (const [index, order] of orders.entries()) {
        await t.test(
          `fence ${alreadyRun ? "with a previous run" : "on first run"}: ${order}`,
          async (scenario) => {
            const tenantId = `demo-order-${Number(alreadyRun)}-${index}`;
            const pair = { ...scope, tenantId };
            const id = 6 + index + Number(alreadyRun) * orders.length;
            await connect(db, id, pair);
            if (alreadyRun)
              assert.equal(
                (await reconcile(db, gateway(), pair, cutoff(30))).aborted,
                false,
              );

            const source = gateway(
              payment("ordered", { tenantId, connectionId: connectionId(id) }),
            );
            if (order === "equal") {
              const results = await Promise.all(
                Array.from({ length: 3 }, () =>
                  reconcile(db, source, pair, cutoff(31)),
                ),
              );
              assert.equal(results.filter(({ aborted }) => !aborted).length, 1);
              assert.equal(
                results.filter(({ reason }) => reason === "stale_snapshot")
                  .length,
                2,
              );
              assert.equal(
                await issues.countDocuments({ ...pair, ...openDiscrepancy }),
                1,
              );
              return;
            }

            const olderFirst = order === "older-first";
            const firstCutoff = cutoff(olderFirst ? 31 : 32);
            const delayedCutoff = cutoff(olderFirst ? 32 : 31);
            const firstRead = Promise.withResolvers<void>();
            const resume = Promise.withResolvers<void>();
            const delayedDb = db.client.db(db.databaseName);
            const collection = delayedDb.collection.bind(delayedDb);
            const fence = collection("reconciliation_runs");
            const findFence = fence.findOne.bind(fence);
            const seenCutoffs: Array<Date | null> = [];
            scenario.mock.method(
              fence,
              "findOne",
              async (...args: Parameters<typeof findFence>) => {
                assert.equal(args[1]?.session?.inTransaction(), true);
                const row = await findFence(...args);
                seenCutoffs.push(row?.asOf ?? null);
                if (seenCutoffs.length === 1) {
                  firstRead.resolve();
                  await resume.promise;
                }
                return row;
              },
            );
            scenario.mock.method(
              delayedDb,
              "collection",
              (name: string, options?: CollectionOptions) =>
                name === "reconciliation_runs"
                  ? fence
                  : collection(name, options),
            );
            // Keep the second transaction's snapshot open across the first commit.
            const delayed = reconcile(
              delayedDb,
              olderFirst ? gateway() : source,
              pair,
              delayedCutoff,
            );

            try {
              await Promise.race([
                firstRead.promise,
                delayed.then(() =>
                  assert.fail("Expected a transactional read of the fence"),
                ),
              ]);
              const immediate = await reconcile(
                db,
                olderFirst ? source : gateway(),
                pair,
                firstCutoff,
              );
              assert.equal(immediate.aborted, false);
            } finally {
              resume.resolve();
              await delayed;
            }
            const later = await delayed;
            assert.equal(later.reason, olderFirst ? null : "stale_snapshot");
            assert.deepEqual(later.asOf, delayedCutoff);
            assert.deepEqual(seenCutoffs.slice(0, 2), [
              alreadyRun ? cutoff(30) : null,
              firstCutoff,
            ]);
            assert.deepEqual(
              (await db.collection("reconciliation_runs").findOne(pair))?.asOf,
              cutoff(32),
            );
            assert.equal(
              await issues.countDocuments({ ...pair, ...openDiscrepancy }),
              0,
            );
            const history = await issues.find(pair).toArray();
            assert.equal(history.length, olderFirst ? 1 : 0);
            if (olderFirst) {
              assert.deepEqual(history[0]?.detectedAt, firstCutoff);
              assert.deepEqual(history[0]?.resolvedAt, delayedCutoff);
            }
          },
        );
      }
    }

    await t.test(
      "closes all obsolete discrepancies across multiple write batches",
      async () => {
        const pair = { ...scope, tenantId: "demo-close-batches" };
        const kind = "missing_in_gateway";
        const total = 501;
        await connect(db, 12, pair);
        await issues.insertMany(
          Array.from({ length: total }, (_, index) => ({
            ...pair,
            kind,
            paymentRef: `paid-${index}`,
            expected: {},
            found: { provider: pair.provider },
            detectedAt: start,
            resolvedAt: null,
          })),
        );
        const asOf = cutoff(35);
        const result = await reconcile(db, gateway(), pair, asOf);
        assert.equal(result.aborted, false);
        assert.equal(result.resolved, total);
        assert.equal(
          await issues.countDocuments({ ...pair, resolvedAt: asOf }),
          total,
        );
        assert.equal(
          await issues.countDocuments({ ...pair, ...openDiscrepancy }),
          0,
        );
      },
    );

    await t.test(
      "empty snapshot closes issues; a pair with no connection writes nothing",
      async () => {
        const result = await reconcile(db, gateway(), other, cutoff(12));
        assert.equal(result.resolved, 1);
        assert.equal(result.aborted, false);
        await reconcile(
          db,
          gateway(
            payment("again", {
              connectionId: connectionId(4),
              tenantId: other.tenantId,
            }),
          ),
          other,
          cutoff(13),
        );
        await db.collection("connections").deleteMany(other);
        const snapshotBefore = await issues.find(other).toArray();
        assert.equal(
          (await reconcile(db, gateway(), other, cutoff(14))).reason,
          "no_connections",
        );
        assert.deepEqual(await issues.find(other).toArray(), snapshotBefore);
      },
    );
  });
});
