import { describe, expect, test } from "vitest";
import { type EventType, eventTypeRank } from "../../src/domain/catalog.ts";
import {
  type ProjectableEvent,
  projectPayment,
} from "../../src/domain/project.ts";
import { referenceProject } from "../property/reference-model.ts";

const T = (sec: number) => new Date(Date.UTC(2026, 11, 26, 12, 0, sec));

function ev(
  externalId: string,
  type: EventType,
  sec: number,
  options?: {
    amountMinor?: bigint | null;
    currency?: string | null;
    captureRef?: string;
    refundRef?: string;
    disputeRef?: string;
    providerType?: string;
  },
): ProjectableEvent {
  return {
    tenantId: "demo-tenant",
    provider: "adyen",
    paymentRef: "pay_001",
    externalId,
    type,
    providerType: options?.providerType ?? type.toUpperCase(),
    typeRank: eventTypeRank[type],
    occurredAt: T(sec),
    data:
      type === "provider.unsupported"
        ? null
        : {
            amountMinor:
              options?.amountMinor === undefined ? null : options.amountMinor,
            currency:
              options?.currency === undefined ? "BRL" : options.currency,
            ...(options?.captureRef ? { captureRef: options.captureRef } : {}),
            ...(options?.refundRef ? { refundRef: options.refundRef } : {}),
            ...(options?.disputeRef ? { disputeRef: options.disputeRef } : {}),
          },
  };
}

function rotate<T>(items: T[], shift: number): T[] {
  if (items.length === 0) return [];
  const k = shift % items.length;
  return [...items.slice(k), ...items.slice(0, k)];
}

function checkAllOrders(
  events: ProjectableEvent[],
  expected: {
    state: string;
    capturedMinor: bigint;
    refundAppliedMinor: bigint;
    refundAwaitingCaptureMinor: bigint;
    chargebackAppliedMinor: bigint;
    netMinor: bigint;
    anomalies?: string[];
  },
) {
  const orders = [
    events,
    [...events].reverse(),
    rotate(events, 1),
    [...rotate(events, 2), ...events], // with duplicates
  ];
  for (const order of orders) {
    const actual = projectPayment(order);
    const ref = referenceProject(
      order.map((e) => ({
        ...e,
        typeRank: e.typeRank ?? eventTypeRank[e.type],
      })),
    );
    expect(actual).toEqual(ref);
    expect(actual.state).toBe(expected.state);
    expect(actual.capturedMinor).toBe(expected.capturedMinor);
    expect(actual.refundAppliedMinor).toBe(expected.refundAppliedMinor);
    expect(actual.refundAwaitingCaptureMinor).toBe(
      expected.refundAwaitingCaptureMinor,
    );
    expect(actual.chargebackAppliedMinor).toBe(expected.chargebackAppliedMinor);
    expect(actual.netMinor).toBe(expected.netMinor);
    if (expected.anomalies !== undefined) {
      expect(actual.anomalies.map((a) => a.reason)).toEqual(expected.anomalies);
    }
  }
}

describe("Projection convergence: 25 golden cases", () => {
  test("1: A -> authorized", () => {
    checkAllOrders(
      [ev("a1", "payment.authorized", 1, { amountMinor: 1000n })],
      {
        state: "authorized",
        capturedMinor: 0n,
        refundAppliedMinor: 0n,
        refundAwaitingCaptureMinor: 0n,
        chargebackAppliedMinor: 0n,
        netMinor: 0n,
        anomalies: [],
      },
    );
  });

  test("2: A, F (F before A) -> authorized, no anomaly", () => {
    checkAllOrders(
      [
        ev("a1", "payment.authorized", 2, { amountMinor: 1000n }),
        ev("f1", "payment.failed", 1, { amountMinor: 1000n }),
      ],
      {
        state: "authorized",
        capturedMinor: 0n,
        refundAppliedMinor: 0n,
        refundAwaitingCaptureMinor: 0n,
        chargebackAppliedMinor: 0n,
        netMinor: 0n,
        anomalies: [],
      },
    );
  });

  test("3: A, F (F after A) -> authorized, failure_after_success", () => {
    checkAllOrders(
      [
        ev("a1", "payment.authorized", 1, { amountMinor: 1000n }),
        ev("f1", "payment.failed", 2, { amountMinor: 1000n }),
      ],
      {
        state: "authorized",
        capturedMinor: 0n,
        refundAppliedMinor: 0n,
        refundAwaitingCaptureMinor: 0n,
        chargebackAppliedMinor: 0n,
        netMinor: 0n,
        anomalies: ["failure_after_success"],
      },
    );
  });

  test("4: F -> failed", () => {
    checkAllOrders([ev("f1", "payment.failed", 1, { amountMinor: 1000n })], {
      state: "failed",
      capturedMinor: 0n,
      refundAppliedMinor: 0n,
      refundAwaitingCaptureMinor: 0n,
      chargebackAppliedMinor: 0n,
      netMinor: 0n,
      anomalies: [],
    });
  });

  test("5: A, V -> voided", () => {
    checkAllOrders(
      [
        ev("a1", "payment.authorized", 1, { amountMinor: 1000n }),
        ev("v1", "payment.voided", 2, { amountMinor: 1000n }),
      ],
      {
        state: "voided",
        capturedMinor: 0n,
        refundAppliedMinor: 0n,
        refundAwaitingCaptureMinor: 0n,
        chargebackAppliedMinor: 0n,
        netMinor: 0n,
        anomalies: [],
      },
    );
  });

  test("6: A, C(c1,1000) -> captured", () => {
    checkAllOrders(
      [
        ev("a1", "payment.authorized", 1, { amountMinor: 1000n }),
        ev("c1_ok", "payment.captured", 2, {
          amountMinor: 1000n,
          captureRef: "c1",
        }),
      ],
      {
        state: "captured",
        capturedMinor: 1000n,
        refundAppliedMinor: 0n,
        refundAwaitingCaptureMinor: 0n,
        chargebackAppliedMinor: 0n,
        netMinor: 1000n,
        anomalies: [],
      },
    );
  });

  test("7: C(c1,1000) without A -> captured", () => {
    checkAllOrders(
      [
        ev("c1_ok", "payment.captured", 2, {
          amountMinor: 1000n,
          captureRef: "c1",
        }),
      ],
      {
        state: "captured",
        capturedMinor: 1000n,
        refundAppliedMinor: 0n,
        refundAwaitingCaptureMinor: 0n,
        chargebackAppliedMinor: 0n,
        netMinor: 1000n,
        anomalies: [],
      },
    );
  });

  test("8: A, C(c1,1000), CF(c1) -> authorized", () => {
    checkAllOrders(
      [
        ev("a1", "payment.authorized", 1, { amountMinor: 1000n }),
        ev("c1_ok", "payment.captured", 2, {
          amountMinor: 1000n,
          captureRef: "c1",
        }),
        ev("c1_fail", "payment.capture_failed", 3, {
          amountMinor: 1000n,
          captureRef: "c1",
        }),
      ],
      {
        state: "authorized",
        capturedMinor: 0n,
        refundAppliedMinor: 0n,
        refundAwaitingCaptureMinor: 0n,
        chargebackAppliedMinor: 0n,
        netMinor: 0n,
        anomalies: [],
      },
    );
  });

  test("9: A, C(c1,1000), V -> captured, void_after_capture", () => {
    checkAllOrders(
      [
        ev("a1", "payment.authorized", 1, { amountMinor: 1000n }),
        ev("c1_ok", "payment.captured", 2, {
          amountMinor: 1000n,
          captureRef: "c1",
        }),
        ev("v1", "payment.voided", 3, { amountMinor: 1000n }),
      ],
      {
        state: "captured",
        capturedMinor: 1000n,
        refundAppliedMinor: 0n,
        refundAwaitingCaptureMinor: 0n,
        chargebackAppliedMinor: 0n,
        netMinor: 1000n,
        anomalies: ["void_after_capture"],
      },
    );
  });

  test("10: R(r1,300) without capture -> pending, awaiting 300", () => {
    checkAllOrders(
      [
        ev("r1_ok", "payment.refunded", 1, {
          amountMinor: 300n,
          refundRef: "r1",
        }),
      ],
      {
        state: "pending",
        capturedMinor: 0n,
        refundAppliedMinor: 0n,
        refundAwaitingCaptureMinor: 300n,
        chargebackAppliedMinor: 0n,
        netMinor: 0n,
        anomalies: [],
      },
    );
  });

  test("11: R(r1,300) before C(c1,1000) -> partially_refunded", () => {
    checkAllOrders(
      [
        ev("r1_ok", "payment.refunded", 1, {
          amountMinor: 300n,
          refundRef: "r1",
        }),
        ev("c1_ok", "payment.captured", 2, {
          amountMinor: 1000n,
          captureRef: "c1",
        }),
      ],
      {
        state: "partially_refunded",
        capturedMinor: 1000n,
        refundAppliedMinor: 300n,
        refundAwaitingCaptureMinor: 0n,
        chargebackAppliedMinor: 0n,
        netMinor: 700n,
        anomalies: [],
      },
    );
  });

  test("12: C(c1,1000) + 2 distinct events same refundRef -> deduplicated", () => {
    checkAllOrders(
      [
        ev("c1_ok", "payment.captured", 1, {
          amountMinor: 1000n,
          captureRef: "c1",
        }),
        ev("r1_created", "payment.refunded", 2, {
          amountMinor: 300n,
          refundRef: "r1",
          providerType: "refund.created",
        }),
        ev("r1_updated", "payment.refunded", 3, {
          amountMinor: 300n,
          refundRef: "r1",
          providerType: "refund.updated",
        }),
      ],
      {
        state: "partially_refunded",
        capturedMinor: 1000n,
        refundAppliedMinor: 300n,
        refundAwaitingCaptureMinor: 0n,
        chargebackAppliedMinor: 0n,
        netMinor: 700n,
        anomalies: [],
      },
    );
  });

  test("13: C(c1,1000), R(r1,300), R(r2,700) -> refunded", () => {
    checkAllOrders(
      [
        ev("c1_ok", "payment.captured", 1, {
          amountMinor: 1000n,
          captureRef: "c1",
        }),
        ev("r1_ok", "payment.refunded", 2, {
          amountMinor: 300n,
          refundRef: "r1",
        }),
        ev("r2_ok", "payment.refunded", 3, {
          amountMinor: 700n,
          refundRef: "r2",
        }),
      ],
      {
        state: "refunded",
        capturedMinor: 1000n,
        refundAppliedMinor: 1000n,
        refundAwaitingCaptureMinor: 0n,
        chargebackAppliedMinor: 0n,
        netMinor: 0n,
        anomalies: [],
      },
    );
  });

  test("14: C(c1,1000), R(r1,300), RF(r1) -> captured", () => {
    checkAllOrders(
      [
        ev("c1_ok", "payment.captured", 1, {
          amountMinor: 1000n,
          captureRef: "c1",
        }),
        ev("r1_ok", "payment.refunded", 2, {
          amountMinor: 300n,
          refundRef: "r1",
        }),
        ev("r1_fail", "payment.refund_failed", 3, {
          amountMinor: 300n,
          refundRef: "r1",
        }),
      ],
      {
        state: "captured",
        capturedMinor: 1000n,
        refundAppliedMinor: 0n,
        refundAwaitingCaptureMinor: 0n,
        chargebackAppliedMinor: 0n,
        netMinor: 1000n,
        anomalies: [],
      },
    );
  });

  test("15: C(c1,1000), R(r1,300), RR(r1) -> captured", () => {
    checkAllOrders(
      [
        ev("c1_ok", "payment.captured", 1, {
          amountMinor: 1000n,
          captureRef: "c1",
        }),
        ev("r1_ok", "payment.refunded", 2, {
          amountMinor: 300n,
          refundRef: "r1",
        }),
        ev("r1_rev", "payment.refund_reversed", 3, {
          amountMinor: 300n,
          refundRef: "r1",
        }),
      ],
      {
        state: "captured",
        capturedMinor: 1000n,
        refundAppliedMinor: 0n,
        refundAwaitingCaptureMinor: 0n,
        chargebackAppliedMinor: 0n,
        netMinor: 1000n,
        anomalies: [],
      },
    );
  });

  test("16: C(c1,1000), R(r1,1200) -> refunded, over_refund", () => {
    checkAllOrders(
      [
        ev("c1_ok", "payment.captured", 1, {
          amountMinor: 1000n,
          captureRef: "c1",
        }),
        ev("r1_ok", "payment.refunded", 2, {
          amountMinor: 1200n,
          refundRef: "r1",
        }),
      ],
      {
        state: "refunded",
        capturedMinor: 1000n,
        refundAppliedMinor: 1000n,
        refundAwaitingCaptureMinor: 200n,
        chargebackAppliedMinor: 0n,
        netMinor: 0n,
        anomalies: ["over_refund"],
      },
    );
  });

  test("17: C(c1,1000), D(d1) -> disputed", () => {
    checkAllOrders(
      [
        ev("c1_ok", "payment.captured", 1, {
          amountMinor: 1000n,
          captureRef: "c1",
        }),
        ev("d1_open", "dispute.opened", 2, {
          amountMinor: 1000n,
          disputeRef: "d1",
        }),
      ],
      {
        state: "disputed",
        capturedMinor: 1000n,
        refundAppliedMinor: 0n,
        refundAwaitingCaptureMinor: 0n,
        chargebackAppliedMinor: 0n,
        netMinor: 1000n,
        anomalies: [],
      },
    );
  });

  test("18: C(c1,1000), D(d1), CB(d1,1000) -> charged_back", () => {
    checkAllOrders(
      [
        ev("c1_ok", "payment.captured", 1, {
          amountMinor: 1000n,
          captureRef: "c1",
        }),
        ev("d1_open", "dispute.opened", 2, {
          amountMinor: 1000n,
          disputeRef: "d1",
        }),
        ev("d1_cb", "dispute.chargeback", 3, {
          amountMinor: 1000n,
          disputeRef: "d1",
        }),
      ],
      {
        state: "charged_back",
        capturedMinor: 1000n,
        refundAppliedMinor: 0n,
        refundAwaitingCaptureMinor: 0n,
        chargebackAppliedMinor: 1000n,
        netMinor: 0n,
        anomalies: [],
      },
    );
  });

  test("19: C(c1,1000), D(d1), CB(d1,1000), CBR(d1) -> captured", () => {
    checkAllOrders(
      [
        ev("c1_ok", "payment.captured", 1, {
          amountMinor: 1000n,
          captureRef: "c1",
        }),
        ev("d1_open", "dispute.opened", 2, {
          amountMinor: 1000n,
          disputeRef: "d1",
        }),
        ev("d1_cb", "dispute.chargeback", 3, {
          amountMinor: 1000n,
          disputeRef: "d1",
        }),
        ev("d1_cbr", "dispute.chargeback_reversed", 4, {
          amountMinor: 1000n,
          disputeRef: "d1",
        }),
      ],
      {
        state: "captured",
        capturedMinor: 1000n,
        refundAppliedMinor: 0n,
        refundAwaitingCaptureMinor: 0n,
        chargebackAppliedMinor: 0n,
        netMinor: 1000n,
        anomalies: [],
      },
    );
  });

  test("20: C(c1,1000), D(d1), DR(d1) -> captured (resolved has no financial effect)", () => {
    checkAllOrders(
      [
        ev("c1_ok", "payment.captured", 1, {
          amountMinor: 1000n,
          captureRef: "c1",
        }),
        ev("d1_open", "dispute.opened", 2, {
          amountMinor: 1000n,
          disputeRef: "d1",
        }),
        ev("d1_res", "dispute.resolved", 3, {
          amountMinor: 1000n,
          disputeRef: "d1",
        }),
      ],
      {
        state: "captured",
        capturedMinor: 1000n,
        refundAppliedMinor: 0n,
        refundAwaitingCaptureMinor: 0n,
        chargebackAppliedMinor: 0n,
        netMinor: 1000n,
        anomalies: [],
      },
    );
  });

  test("21: D(d1) without capture -> pending, dispute_without_capture", () => {
    checkAllOrders(
      [
        ev("d1_open", "dispute.opened", 1, {
          amountMinor: 1000n,
          disputeRef: "d1",
        }),
      ],
      {
        state: "pending",
        capturedMinor: 0n,
        refundAppliedMinor: 0n,
        refundAwaitingCaptureMinor: 0n,
        chargebackAppliedMinor: 0n,
        netMinor: 0n,
        anomalies: ["dispute_without_capture"],
      },
    );
  });

  test("22: C(c1,1000 BRL), R(r1,300 USD) -> captured, currency_mismatch", () => {
    checkAllOrders(
      [
        ev("c1_ok", "payment.captured", 1, {
          amountMinor: 1000n,
          currency: "BRL",
          captureRef: "c1",
        }),
        ev("r1_ok", "payment.refunded", 2, {
          amountMinor: 300n,
          currency: "USD",
          refundRef: "r1",
        }),
      ],
      {
        state: "captured",
        capturedMinor: 1000n,
        refundAppliedMinor: 0n,
        refundAwaitingCaptureMinor: 0n,
        chargebackAppliedMinor: 0n,
        netMinor: 1000n,
        anomalies: ["currency_mismatch"],
      },
    );
  });

  test("23: C(c1,1000), U -> captured, unsupported ignored", () => {
    checkAllOrders(
      [
        ev("c1_ok", "payment.captured", 1, {
          amountMinor: 1000n,
          captureRef: "c1",
        }),
        ev("u1", "provider.unsupported", 2),
      ],
      {
        state: "captured",
        capturedMinor: 1000n,
        refundAppliedMinor: 0n,
        refundAwaitingCaptureMinor: 0n,
        chargebackAppliedMinor: 0n,
        netMinor: 1000n,
        anomalies: [],
      },
    );
  });

  test("24: C(c1,600), C(c2,400), R(r1,1000) -> refunded", () => {
    checkAllOrders(
      [
        ev("c1_ok", "payment.captured", 1, {
          amountMinor: 600n,
          captureRef: "c1",
        }),
        ev("c2_ok", "payment.captured", 2, {
          amountMinor: 400n,
          captureRef: "c2",
        }),
        ev("r1_ok", "payment.refunded", 3, {
          amountMinor: 1000n,
          refundRef: "r1",
        }),
      ],
      {
        state: "refunded",
        capturedMinor: 1000n,
        refundAppliedMinor: 1000n,
        refundAwaitingCaptureMinor: 0n,
        chargebackAppliedMinor: 0n,
        netMinor: 0n,
        anomalies: [],
      },
    );
  });

  test("25: A and F with identical occurredAt -> authorized, failure_after_success", () => {
    checkAllOrders(
      [
        ev("f_tie", "payment.failed", 10, { amountMinor: 1000n }),
        ev("a_tie", "payment.authorized", 10, { amountMinor: 1000n }),
      ],
      {
        state: "authorized",
        capturedMinor: 0n,
        refundAppliedMinor: 0n,
        refundAwaitingCaptureMinor: 0n,
        chargebackAppliedMinor: 0n,
        netMinor: 0n,
        anomalies: ["failure_after_success"],
      },
    );
  });
});

function assertOrdersConverge(events: ProjectableEvent[]) {
  const orders = [
    events,
    [...events].reverse(),
    rotate(events, Math.max(1, Math.floor(events.length / 3))),
    [...rotate(events, 1), events[0] as ProjectableEvent],
  ];
  const baseline = projectPayment(events);
  for (const order of orders) {
    const actual = projectPayment(order);
    const ref = referenceProject(
      order.map((e) => ({
        ...e,
        typeRank: e.typeRank ?? eventTypeRank[e.type],
      })),
    );
    expect(actual).toEqual(baseline);
    expect(actual).toEqual(ref);
  }
  return baseline;
}

describe("Nota 01 boundary cases F1-F14", () => {
  test("F1: 200 distinct events -> projectedEventCount 200, no too_many_events", () => {
    const events = Array.from({ length: 200 }, (_, i) =>
      ev(`e_${String(i).padStart(3, "0")}`, "payment.captured", i + 1, {
        amountMinor: 10n,
        captureRef: `c_${i}`,
      }),
    );
    const result = assertOrdersConverge(events);
    expect(result.eventCount).toBe(200);
    expect(result.projectedEventCount).toBe(200);
    expect(result.anomalies).toEqual([]);
    expect(result.capturedMinor).toBe(2000n);
  });

  test("F2 & F3: 201 events with lowest K arriving last -> identical across orders", () => {
    const events = Array.from({ length: 200 }, (_, i) =>
      ev(`e_${String(i + 1).padStart(3, "0")}`, "payment.captured", i + 10, {
        amountMinor: 10n,
        captureRef: `c_${i + 1}`,
      }),
    );
    const earliest = ev("e_000", "payment.captured", 1, {
      amountMinor: 500n,
      captureRef: "c_0",
    });
    const order1 = [...events, earliest];
    const order2 = [earliest, ...events];
    const order3 = rotate(order1, 77);
    const order4 = [...order1].reverse();

    const baseline = projectPayment(order1);
    expect(baseline.eventCount).toBe(201);
    expect(baseline.projectedEventCount).toBe(200);
    expect(baseline.capturedMinor).toBe(2490n); // 500 + 199*10
    expect(baseline.anomalies).toEqual([
      { reason: "too_many_events", externalId: "e_200" },
    ]);
    for (const order of [order2, order3, order4, [...order1, earliest]]) {
      expect(projectPayment(order)).toEqual(baseline);
      expect(projectPayment(order)).toEqual(
        referenceProject(
          order.map((e) => ({
            ...e,
            typeRank: e.typeRank ?? eventTypeRank[e.type],
          })),
        ),
      );
    }
  });

  test("F4 & F5: 50 vs 51 refund identities -> omitted count and full sum", () => {
    const capture = ev("cap", "payment.captured", 1, {
      amountMinor: 10000n,
      captureRef: "c1",
    });
    const refs50 = Array.from({ length: 50 }, (_, i) =>
      ev(`ref_${String(i).padStart(2, "0")}`, "payment.refunded", i + 2, {
        amountMinor: 10n,
        refundRef: `r_${String(i).padStart(2, "0")}`,
      }),
    );
    const r50 = assertOrdersConverge([capture, ...refs50]);
    expect(r50.refunds).toHaveLength(50);
    expect(r50.refundsOmitted).toBe(0);
    expect(r50.refundAppliedMinor).toBe(500n);

    const extra = ev("ref_50", "payment.refunded", 60, {
      amountMinor: 25n,
      refundRef: "r_50",
    });
    const r51 = assertOrdersConverge([capture, ...refs50, extra]);
    expect(r51.refunds).toHaveLength(50);
    expect(r51.refundsOmitted).toBe(1);
    expect(r51.refundAppliedMinor).toBe(525n);
  });

  test("F6 & F7: 20 vs 21 events on same refundRef -> externalIdsOmitted", () => {
    const events20 = Array.from({ length: 20 }, (_, i) =>
      ev(`re_${String(i).padStart(2, "0")}`, "payment.refunded", i + 1, {
        amountMinor: 100n,
        refundRef: "r1",
      }),
    );
    const p20 = assertOrdersConverge(events20);
    expect(p20.refunds[0]?.externalIds).toHaveLength(20);
    expect(p20.refunds[0]?.externalIdsOmitted).toBe(0);

    const ev21 = ev("re_20", "payment.refunded", 25, {
      amountMinor: 150n,
      refundRef: "r1",
    });
    const p21 = assertOrdersConverge([...events20, ev21]);
    expect(p21.refunds[0]?.externalIds).toHaveLength(20);
    expect(p21.refunds[0]?.externalIdsOmitted).toBe(1);
    expect(p21.refunds[0]?.amountMinor).toBe(150n);
    expect(p21.anomalies).toEqual([
      { reason: "amount_conflict", externalId: "re_20" },
    ]);
  });

  test("F8: 50 vs 51 anomalies -> anomaliesOmitted", () => {
    const auth = ev("a1", "payment.authorized", 1, {
      amountMinor: 100n,
      currency: "BRL",
    });
    const mismatches50 = Array.from({ length: 50 }, (_, i) =>
      ev(`m_${String(i).padStart(2, "0")}`, "payment.refunded", i + 2, {
        amountMinor: 10n,
        currency: "USD",
        refundRef: `r_${i}`,
      }),
    );
    const p50 = assertOrdersConverge([auth, ...mismatches50]);
    expect(p50.anomalies).toHaveLength(50);
    expect(p50.anomaliesOmitted).toBe(0);

    const extra = ev("m_50", "payment.refunded", 60, {
      amountMinor: 10n,
      currency: "USD",
      refundRef: "r_50",
    });
    const p51 = assertOrdersConverge([auth, ...mismatches50, extra]);
    expect(p51.anomalies).toHaveLength(50);
    expect(p51.anomaliesOmitted).toBe(1);
  });

  test("F9 & F10: currency winner follows lowest K among authorized/captured", () => {
    const f9 = [
      ev("a_brl", "payment.authorized", 5, {
        amountMinor: 1000n,
        currency: "BRL",
      }),
      ev("c_usd", "payment.captured", 1, {
        amountMinor: 500n,
        currency: "USD",
        captureRef: "c1",
      }),
    ];
    const p9 = assertOrdersConverge(f9);
    expect(p9.currency).toBe("USD");
    expect(p9.currencyConflict).toBe(true);
    expect(p9.capturedMinor).toBe(500n);
    expect(p9.anomalies).toEqual([
      { reason: "currency_mismatch", externalId: "a_brl" },
    ]);

    const f10 = [
      ev("a_brl", "payment.authorized", 1, {
        amountMinor: 1000n,
        currency: "BRL",
      }),
      ev("c_usd", "payment.captured", 5, {
        amountMinor: 500n,
        currency: "USD",
        captureRef: "c1",
      }),
    ];
    const p10 = assertOrdersConverge(f10);
    expect(p10.currency).toBe("BRL");
    expect(p10.currencyConflict).toBe(true);
    expect(p10.state).toBe("authorized");
    expect(p10.capturedMinor).toBe(0n);
    expect(p10.anomalies).toEqual([
      { reason: "currency_mismatch", externalId: "c_usd" },
    ]);
  });

  test("F11: only R(r1, 300 BRL) -> fallback currency BRL, pending, awaiting 300", () => {
    const p11 = assertOrdersConverge([
      ev("r1", "payment.refunded", 1, {
        amountMinor: 300n,
        currency: "BRL",
        refundRef: "r1",
      }),
    ]);
    expect(p11.currency).toBe("BRL");
    expect(p11.state).toBe("pending");
    expect(p11.refundAwaitingCaptureMinor).toBe(300n);
  });

  test("F12: C(c1, 1000) and C(c1, 900) -> last in K wins + amount_conflict", () => {
    checkAllOrders(
      [
        ev("c1_a", "payment.captured", 1, {
          amountMinor: 1000n,
          captureRef: "c1",
        }),
        ev("c1_b", "payment.captured", 2, {
          amountMinor: 900n,
          captureRef: "c1",
        }),
      ],
      {
        state: "captured",
        capturedMinor: 900n,
        refundAppliedMinor: 0n,
        refundAwaitingCaptureMinor: 0n,
        chargebackAppliedMinor: 0n,
        netMinor: 900n,
        anomalies: ["amount_conflict"],
      },
    );
  });

  test("F13: C(c1, 1000), CB(d1, null) -> captured, missing_amount, chargeback 0", () => {
    checkAllOrders(
      [
        ev("c1_ok", "payment.captured", 1, {
          amountMinor: 1000n,
          captureRef: "c1",
        }),
        ev("cb_null", "dispute.chargeback", 2, {
          amountMinor: null,
          disputeRef: "d1",
        }),
      ],
      {
        state: "captured",
        capturedMinor: 1000n,
        refundAppliedMinor: 0n,
        refundAwaitingCaptureMinor: 0n,
        chargebackAppliedMinor: 0n,
        netMinor: 1000n,
        anomalies: ["missing_amount"],
      },
    );
  });

  test("F14: no currency anywhere -> currency null, values 0, state from auth", () => {
    const p14 = assertOrdersConverge([
      ev("a_null", "payment.authorized", 1, {
        amountMinor: null,
        currency: null,
      }),
    ]);
    expect(p14.currency).toBeNull();
    expect(p14.state).toBe("authorized");
    expect(p14.capturedMinor).toBe(0n);
    expect(p14.netMinor).toBe(0n);
  });
});
