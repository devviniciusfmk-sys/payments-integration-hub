import * as fc from "fast-check";
import { type Db, Long, type MongoClient } from "mongodb";
import { describe, expect, test } from "vitest";
import { up } from "../../migrations/0001-collections.ts";
import { up as up500 } from "../../migrations/0500-by-payment-k.ts";
import { createMongoClient } from "../../src/db/client.ts";
import { applyGatewayEvents } from "../../src/db/payments.ts";
import { type EventType, eventTypeRank } from "../../src/domain/catalog.ts";
import {
  type ProjectableEvent,
  projectPayment,
} from "../../src/domain/project.ts";
import type { NormalizedEvent } from "../../src/gateways/gateway.ts";
import {
  COMPARABLE_PAYMENT_KEYS,
  OPERATIONAL_PAYMENT_KEYS,
  type RefEvent,
  referenceProject,
} from "./reference-model.ts";

const seed = process.env.FC_SEED
  ? Number.parseInt(process.env.FC_SEED, 10)
  : 20261226;
const pureRuns = process.env.FC_NUM_RUNS
  ? Number.parseInt(process.env.FC_NUM_RUNS, 10)
  : 1000;
const mongoUri = process.env.MONGODB_URI;
const mongoRuns = process.env.FC_MONGO_RUNS
  ? Number.parseInt(process.env.FC_MONGO_RUNS, 10)
  : 100;

if (
  Number.isNaN(seed) ||
  Number.isNaN(pureRuns) ||
  pureRuns < 10 ||
  pureRuns > 5000
) {
  throw new Error("FC_SEED or FC_NUM_RUNS out of valid range (10..5000)");
}

const deliverableTypes: EventType[] = [
  "payment.authorized",
  "payment.failed",
  "payment.voided",
  "payment.capture_pending",
  "payment.captured",
  "payment.capture_failed",
  "payment.refund_pending",
  "payment.refunded",
  "payment.refund_failed",
  "payment.refund_reversed",
  "dispute.opened",
  "dispute.chargeback",
  "dispute.chargeback_reversed",
  "dispute.resolved",
];

type GeneratedSpec = {
  type: EventType;
  suffix: string;
  secOffset: number;
  amountMinor: bigint | null;
  currency: string | null;
  refSlot: number;
  repeats: number;
};

function materializeEvents(
  specs: GeneratedSpec[],
  opts: {
    tenantId: string;
    paymentRef: string;
    provider: "adyen" | "paypal";
    maxCaptureRefs: number;
    maxRefundRefs: number;
    maxDisputeRefs: number;
    externalIdPrefix?: string;
  },
): { unique: ProjectableEvent[]; shuffledWithDupes: ProjectableEvent[] } {
  const baseMs = Date.UTC(2026, 11, 26, 12, 0, 0);
  const unique: ProjectableEvent[] = [];
  const withDupes: ProjectableEvent[] = [];

  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i];
    if (!spec) {
      continue;
    }
    const prefix = opts.externalIdPrefix ?? "evt";
    const externalId = `${prefix}_${String(i).padStart(3, "0")}_${spec.suffix}`;
    const data: NonNullable<ProjectableEvent["data"]> = {
      amountMinor: spec.amountMinor,
      currency: spec.currency,
    };
    if (
      spec.type === "payment.capture_pending" ||
      spec.type === "payment.captured" ||
      spec.type === "payment.capture_failed"
    ) {
      data.captureRef = `c${(spec.refSlot % opts.maxCaptureRefs) + 1}`;
    } else if (
      spec.type === "payment.refund_pending" ||
      spec.type === "payment.refunded" ||
      spec.type === "payment.refund_failed" ||
      spec.type === "payment.refund_reversed"
    ) {
      data.refundRef = `r${(spec.refSlot % opts.maxRefundRefs) + 1}`;
    } else if (spec.type.startsWith("dispute.")) {
      data.disputeRef = `d${(spec.refSlot % opts.maxDisputeRefs) + 1}`;
    }

    const event: ProjectableEvent = {
      tenantId: opts.tenantId,
      provider: opts.provider,
      paymentRef: opts.paymentRef,
      externalId,
      type: spec.type,
      providerType: `FIX_${spec.type.replaceAll(".", "_").toUpperCase()}`,
      typeRank: eventTypeRank[spec.type],
      occurredAt: new Date(baseMs + spec.secOffset * 1000),
      data,
    };
    unique.push(event);
    for (let r = 0; r < spec.repeats; r += 1) {
      withDupes.push(event);
    }
  }

  return { unique, shuffledWithDupes: withDupes };
}

function deterministicShuffle<T>(items: T[], shuffleSeed: number): T[] {
  const out = [...items];
  let s = shuffleSeed >>> 0;
  for (let i = out.length - 1; i > 0; i -= 1) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    const j = s % (i + 1);
    const tmp = out[i];
    const swap = out[j];
    if (tmp === undefined || swap === undefined) {
      continue;
    }
    out[i] = swap;
    out[j] = tmp;
  }
  return out;
}

const eventSpecArb: fc.Arbitrary<GeneratedSpec> = fc.record({
  type: fc.constantFrom(...deliverableTypes),
  suffix: fc.constantFrom("a", "b", "c"),
  secOffset: fc.integer({ min: 0, max: 120 }),
  amountMinor: fc.oneof(
    { weight: 8, arbitrary: fc.bigInt({ min: 0n, max: 5000n }) },
    { weight: 1, arbitrary: fc.constant(null) },
  ),
  currency: fc.oneof(
    { weight: 8, arbitrary: fc.constant("BRL") },
    { weight: 1, arbitrary: fc.constant("USD") },
    { weight: 1, arbitrary: fc.constant(null) },
  ),
  refSlot: fc.integer({ min: 0, max: 51 }),
  repeats: fc.integer({ min: 1, max: 3 }),
});

function pickComparable(doc: Record<string, unknown>): Record<string, unknown> {
  const allowed = new Set<string>([
    ...COMPARABLE_PAYMENT_KEYS,
    ...OPERATIONAL_PAYMENT_KEYS,
  ]);
  for (const key of Object.keys(doc)) {
    expect(allowed.has(key), `Unclassified payment key: ${key}`).toBe(true);
  }
  const out: Record<string, unknown> = {};
  for (const key of COMPARABLE_PAYMENT_KEYS) {
    out[key] = doc[key];
  }
  return out;
}

function normalizeMongoPayment(
  doc: Record<string, unknown>,
): Record<string, unknown> {
  const toBig = (v: unknown): bigint => {
    if (typeof v === "bigint") return v;
    if (typeof v === "number") return BigInt(v);
    if (v instanceof Long) return v.toBigInt();
    throw new Error(`Unexpected numeric type for ${String(v)}`);
  };
  const mapIds = (arr: unknown) =>
    (arr as Array<Record<string, unknown>>).map((item) => ({
      ref: item.ref,
      status: item.status,
      amountMinor: toBig(item.amountMinor),
      externalIds: item.externalIds,
      externalIdsOmitted: item.externalIdsOmitted,
    }));

  const comparable = pickComparable(doc);
  return {
    ...comparable,
    capturedMinor: toBig(comparable.capturedMinor),
    refundAppliedMinor: toBig(comparable.refundAppliedMinor),
    refundAwaitingCaptureMinor: toBig(comparable.refundAwaitingCaptureMinor),
    chargebackAppliedMinor: toBig(comparable.chargebackAppliedMinor),
    netMinor: toBig(comparable.netMinor),
    captures: mapIds(comparable.captures),
    refunds: mapIds(comparable.refunds),
    disputes: mapIds(comparable.disputes),
  };
}

describe("Item 11 fast-check convergence properties", () => {
  test(`pure projection converges across ${pureRuns} randomized runs (FC_SEED=${seed})`, () => {
    let boundaryRuns = 0;
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 20 }),
        fc.integer({ min: 0, max: 2_147_483_647 }),
        fc.array(eventSpecArb, { minLength: 1, maxLength: 14 }),
        fc.array(eventSpecArb, { minLength: 0, maxLength: 4 }),
        (bucket, shuffleSeed, baseSpecs, extraSpecs) => {
          const isBoundary = bucket === 1;
          let specs = baseSpecs;
          let maxCap = 3;
          let maxRef = 3;
          let maxDsp = 2;
          if (isBoundary) {
            boundaryRuns += 1;
            maxCap = 52;
            maxRef = 52;
            maxDsp = 52;
            const targetLen = 205;
            specs = Array.from({ length: targetLen }, (_, idx) => {
              const template =
                baseSpecs[idx % baseSpecs.length] ??
                extraSpecs[0] ??
                baseSpecs[0];
              if (!template) {
                throw new Error("Empty generated event specs");
              }
              return {
                ...template,
                secOffset: idx % 30,
                refSlot: idx < 22 ? 0 : idx % 52,
                repeats: idx % 5 === 0 ? 2 : 1,
              };
            });
          }

          const { unique, shuffledWithDupes } = materializeEvents(specs, {
            tenantId: "demo-tenant",
            paymentRef: "pay_fc_pure",
            provider: "adyen",
            maxCaptureRefs: maxCap,
            maxRefundRefs: maxRef,
            maxDisputeRefs: maxDsp,
          });
          const shuffled = deterministicShuffle(shuffledWithDupes, shuffleSeed);
          const actual = projectPayment(shuffled);
          const expected = referenceProject(
            unique.map((e) => ({
              ...e,
              typeRank: e.typeRank ?? eventTypeRank[e.type],
            })) as RefEvent[],
          );

          expect(
            pickComparable(actual as unknown as Record<string, unknown>),
          ).toEqual(expected);
          expect(projectPayment([...unique].reverse())).toEqual(actual);
        },
      ),
      { seed, numRuns: pureRuns },
    );
    expect(boundaryRuns).toBeGreaterThan(0);
  });

  test.skipIf(!mongoUri)(
    `MongoDB replica set converges across ${mongoRuns} runs (20 parallel)`,
    async () => {
      if (!mongoUri) {
        return;
      }
      let client: MongoClient | undefined;
      let db: Db | undefined;
      const dbName = `hub_fc_${Date.now()}`;
      try {
        client = createMongoClient(mongoUri);
        await client.connect();
        db = client.db(dbName);
        await up(db);
        await up500(db);
        const activeDb = db;
        const activeClient = client;

        let runIndex = 0;
        await fc.assert(
          fc.asyncProperty(
            fc.integer({ min: 0, max: 2_147_483_647 }),
            fc.array(eventSpecArb, { minLength: 1, maxLength: 8 }),
            async (shuffleSeed, rawSpecs) => {
              runIndex += 1;
              const paymentRef = `pay_fc_${runIndex}`;
              const isParallel = runIndex <= 20;
              const specs = rawSpecs.map((s) => ({
                ...s,
                repeats: Math.min(s.repeats, 2),
              }));
              const { unique, shuffledWithDupes } = materializeEvents(specs, {
                tenantId: "demo-tenant",
                paymentRef,
                provider: "adyen",
                maxCaptureRefs: 3,
                maxRefundRefs: 3,
                maxDisputeRefs: 2,
                externalIdPrefix: paymentRef,
              });
              const shuffled = deterministicShuffle(
                shuffledWithDupes,
                shuffleSeed,
              );

              const sendOne = async (event: ProjectableEvent) => {
                const normalized: NormalizedEvent = {
                  provider: event.provider,
                  externalId: event.externalId,
                  type: event.type,
                  providerType: event.providerType,
                  typeRank: event.typeRank ?? eventTypeRank[event.type],
                  occurredAt: event.occurredAt,
                  paymentRef: event.paymentRef,
                  data: event.data,
                };
                return applyGatewayEvents(activeDb, activeClient, {
                  tenantId: "demo-tenant",
                  connectionId: `con_${"d".repeat(16)}`,
                  rawBody: Buffer.from(
                    JSON.stringify({ ext: event.externalId }),
                  ),
                  contentType: "application/json",
                  receivedAt: new Date("2026-12-26T15:30:00Z"),
                  events: [normalized],
                });
              };

              if (isParallel) {
                await Promise.all(shuffled.map((e) => sendOne(e)));
              } else {
                for (const event of shuffled) {
                  await sendOne(event);
                }
              }

              const storedCount = await activeDb
                .collection("events")
                .countDocuments({
                  tenantId: "demo-tenant",
                  provider: "adyen",
                  paymentRef,
                });
              expect(storedCount).toBe(unique.length);

              const paymentDoc = await activeDb.collection("payments").findOne({
                tenantId: "demo-tenant",
                provider: "adyen",
                paymentRef,
              });
              expect(paymentDoc).not.toBeNull();
              const expected = referenceProject(
                unique.map((e) => ({
                  ...e,
                  typeRank: e.typeRank ?? eventTypeRank[e.type],
                })) as RefEvent[],
              );
              expect(
                normalizeMongoPayment(paymentDoc as Record<string, unknown>),
              ).toEqual(expected);
            },
          ),
          { seed, numRuns: mongoRuns },
        );
      } finally {
        if (db) {
          await db.dropDatabase().catch(() => undefined);
        }
        await client?.close();
      }
    },
    180_000,
  );
});
