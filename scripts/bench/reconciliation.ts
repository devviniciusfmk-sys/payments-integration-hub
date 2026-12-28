import assert from "node:assert/strict";
import { type Db, Long } from "mongodb";
import type { FakePayment } from "../../src/reconciliation/gateway.ts";
import { reconcile } from "../../src/reconciliation/run.ts";
import { benchScope, connectionId, paymentRef } from "./webhooks.ts";

export async function seedProjection(db: Db, count: number) {
  const date = new Date();
  const amountMinor = Long.fromNumber(120);
  await db.collection("payments").insertMany(
    Array.from({ length: count }, (_, index) => ({
      ...benchScope,
      paymentRef: paymentRef(index),
      state: "captured",
      currency: "USD",
      currencyConflict: false,
      capturedMinor: amountMinor,
      refundAppliedMinor: Long.ZERO,
      refundAwaitingCaptureMinor: Long.ZERO,
      chargebackAppliedMinor: Long.ZERO,
      netMinor: amountMinor,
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
      lastEventAt: date,
      stateVersion: 1,
      updatedAt: date,
    })),
  );
  return {
    cutoff: new Date(date.getTime() + 1),
    rows: Array.from(
      { length: count },
      (_, index): FakePayment => ({
        ...benchScope,
        connectionId,
        paymentRef: paymentRef(index),
        amountMinor: index === 0 ? 121 : 120,
        currency: "USD",
        status: "captured",
        occurredAt: date.toISOString(),
      }),
    ),
  };
}

export async function measureReconciliation(
  db: Db,
  fixture: Awaited<ReturnType<typeof seedProjection>>,
) {
  const transactionLimitMs = 10000;
  let transactionMs = 0;
  const result = await reconcile(
    db,
    { list: () => fixture.rows },
    benchScope,
    fixture.cutoff,
    (duration) => {
      transactionMs = duration;
    },
  );
  assert.equal(result.aborted, false);
  assert.equal(result.scanned, fixture.rows.length);
  assert.equal(result.opened, 1);
  assert(transactionMs > 0, "Reconciliation transaction timing unavailable");
  return {
    scanned: result.scanned,
    opened: result.opened,
    transactionMs,
    transactionLimitMs,
    withinTransactionLimit: transactionMs <= transactionLimitMs,
  };
}
