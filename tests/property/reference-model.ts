/**
 * Independent reference model. Does not import src/domain/project.ts.
 */
export type RefEvent = {
  tenantId: string;
  connectionId?: string;
  provider: "stripe" | "adyen" | "paypal";
  paymentRef: string;
  externalId: string;
  type: string;
  providerType: string;
  typeRank: number;
  occurredAt: Date;
  data: {
    amountMinor: bigint | null;
    currency: string | null;
    captureRef?: string;
    refundRef?: string;
    disputeRef?: string;
  } | null;
};

const reasonOrder: Record<string, number> = {
  currency_mismatch: 10,
  amount_conflict: 20,
  missing_amount: 30,
  over_refund: 40,
  over_chargeback: 50,
  void_after_capture: 60,
  failure_after_success: 70,
  dispute_without_capture: 80,
  too_many_events: 90,
};

function byteCmp(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function keyCmp(a: RefEvent, b: RefEvent): number {
  return (
    a.occurredAt.getTime() - b.occurredAt.getTime() ||
    a.typeRank - b.typeRank ||
    byteCmp(a.providerType, b.providerType) ||
    byteCmp(a.externalId, b.externalId) ||
    byteCmp(a.connectionId ?? "", b.connectionId ?? "")
  );
}

function pickGroup(
  events: RefEvent[],
  getRef: (e: RefEvent) => string,
  mapStatus: (t: string) => string,
  weights: Record<string, number>,
  hasCurrency: boolean,
) {
  const buckets = new Map<string, RefEvent[]>();
  for (const e of events) {
    const ref = getRef(e);
    buckets.set(ref, [...(buckets.get(ref) ?? []), e]);
  }
  const anomalies: Array<{
    reason: string;
    externalId: string;
    event: RefEvent;
  }> = [];
  const entries = [...buckets.entries()].map(([ref, list]) => {
    const ordered = [...list].sort(keyCmp);
    const maxW = Math.max(
      ...ordered.map((e) => weights[mapStatus(e.type)] ?? -1),
    );
    const dom = ordered.filter((e) => weights[mapStatus(e.type)] === maxW);
    const winner = dom[dom.length - 1];
    if (!winner) {
      throw new Error("Empty dominant group");
    }
    for (let i = 1; i < dom.length; i += 1) {
      if (
        (dom[i]?.data?.amountMinor ?? null) !==
        (dom[i - 1]?.data?.amountMinor ?? null)
      ) {
        const event = dom[i];
        if (event) {
          anomalies.push({
            reason: "amount_conflict",
            externalId: event.externalId,
            event,
          });
        }
      }
    }
    const amt = winner.data?.amountMinor ?? null;
    if (amt === null) {
      anomalies.push({
        reason: "missing_amount",
        externalId: winner.externalId,
        event: winner,
      });
    }
    const first = ordered[0];
    if (!first) {
      throw new Error("Empty identity group");
    }
    const distinctIds: string[] = [];
    const seenIds = new Set<string>();
    for (const e of ordered) {
      if (!seenIds.has(e.externalId)) {
        seenIds.add(e.externalId);
        distinctIds.push(e.externalId);
      }
    }
    return {
      first,
      winner,
      summary: {
        ref,
        status: mapStatus(winner.type),
        amountMinor: hasCurrency ? (amt ?? 0n) : 0n,
        externalIds: distinctIds.slice(0, 20),
        externalIdsOmitted: Math.max(0, distinctIds.length - 20),
      },
    };
  });
  entries.sort(
    (a, b) => keyCmp(a.first, b.first) || byteCmp(a.summary.ref, b.summary.ref),
  );
  return { entries, anomalies };
}

export function referenceProject(rawEvents: RefEvent[]) {
  const supported = rawEvents.filter((e) => e.type !== "provider.unsupported");
  const uniqueMap = new Map<string, RefEvent>();
  for (const e of supported) {
    const dedupeKey = `${e.connectionId ?? ""}\0${e.externalId}`;
    if (!uniqueMap.has(dedupeKey)) {
      uniqueMap.set(dedupeKey, e);
    }
  }
  const all = [...uniqueMap.values()].sort(keyCmp);
  const sliced = all.slice(0, 200);
  const anomalies = new Map<
    string,
    { reason: string; externalId: string; event: RefEvent }
  >();
  const putAnom = (reason: string, event: RefEvent) => {
    const key = `${reason}|${event.externalId}`;
    const existing = anomalies.get(key);
    if (!existing || keyCmp(event, existing.event) < 0) {
      anomalies.set(key, { reason, externalId: event.externalId, event });
    }
  };
  const overflow = all[200];
  if (overflow) {
    putAnom("too_many_events", overflow);
  }
  const primaryCurrency =
    sliced.find(
      (e) =>
        (e.type === "payment.authorized" || e.type === "payment.captured") &&
        e.data?.currency,
    )?.data?.currency ??
    sliced.find((e) => e.data?.currency)?.data?.currency ??
    null;

  let currencyConflict = false;
  const active: RefEvent[] = [];
  for (const e of sliced) {
    const c = e.data?.currency ?? null;
    if (primaryCurrency !== null && c !== null && c !== primaryCurrency) {
      currencyConflict = true;
      putAnom("currency_mismatch", e);
    } else {
      active.push(e);
    }
  }

  const auth = active.filter((e) =>
    ["payment.authorized", "payment.failed", "payment.voided"].includes(e.type),
  );
  const firstAuth = auth.find((e) => e.type === "payment.authorized");
  const authEff = auth.some((e) => e.type === "payment.voided")
    ? "voided"
    : firstAuth
      ? "authorized"
      : auth.some((e) => e.type === "payment.failed")
        ? "failed"
        : "none";
  if (firstAuth) {
    for (const e of auth) {
      if (e.type === "payment.failed" && keyCmp(e, firstAuth) > 0) {
        putAnom("failure_after_success", e);
      }
    }
  }

  const hasCurrency = primaryCurrency !== null;
  const caps = pickGroup(
    active.filter((e) =>
      [
        "payment.capture_pending",
        "payment.captured",
        "payment.capture_failed",
      ].includes(e.type),
    ),
    (e) => e.data?.captureRef ?? e.paymentRef,
    (t) =>
      t === "payment.captured"
        ? "captured"
        : t === "payment.capture_failed"
          ? "capture_failed"
          : "capture_pending",
    { capture_pending: 1, captured: 2, capture_failed: 3 },
    hasCurrency,
  );
  const refs = pickGroup(
    active.filter((e) =>
      [
        "payment.refund_pending",
        "payment.refunded",
        "payment.refund_failed",
        "payment.refund_reversed",
      ].includes(e.type),
    ),
    (e) => e.data?.refundRef ?? e.paymentRef,
    (t) =>
      t === "payment.refunded"
        ? "refunded"
        : t === "payment.refund_failed"
          ? "refund_failed"
          : t === "payment.refund_reversed"
            ? "refund_reversed"
            : "refund_pending",
    { refund_pending: 1, refunded: 2, refund_failed: 3, refund_reversed: 3 },
    hasCurrency,
  );
  const dsps = pickGroup(
    active.filter((e) =>
      [
        "dispute.opened",
        "dispute.chargeback",
        "dispute.chargeback_reversed",
        "dispute.resolved",
      ].includes(e.type),
    ),
    (e) => e.data?.disputeRef ?? e.paymentRef,
    (t) =>
      t === "dispute.chargeback"
        ? "chargeback"
        : t === "dispute.chargeback_reversed"
          ? "chargeback_reversed"
          : t === "dispute.resolved"
            ? "resolved"
            : "opened",
    { opened: 1, resolved: 2, chargeback: 3, chargeback_reversed: 4 },
    hasCurrency,
  );
  for (const a of [...caps.anomalies, ...refs.anomalies, ...dsps.anomalies]) {
    putAnom(a.reason, a.event);
  }

  const capturedMinor = caps.entries
    .filter((x) => x.summary.status === "captured")
    .reduce((s, x) => s + x.summary.amountMinor, 0n);
  const refundedEntries = refs.entries
    .filter((x) => x.summary.status === "refunded")
    .sort((a, b) => keyCmp(a.winner, b.winner));
  const refundedMinor = refundedEntries.reduce(
    (s, x) => s + x.summary.amountMinor,
    0n,
  );
  const cbEntries = dsps.entries
    .filter((x) => x.summary.status === "chargeback")
    .sort((a, b) => keyCmp(a.winner, b.winner));
  const cbMinor = cbEntries.reduce((s, x) => s + x.summary.amountMinor, 0n);

  const minBigInt = (a: bigint, b: bigint): bigint => (a < b ? a : b);
  const refundAppliedMinor = minBigInt(refundedMinor, capturedMinor);
  const refundAwaitingCaptureMinor = refundedMinor - refundAppliedMinor;
  const avail = capturedMinor - refundAppliedMinor;
  const chargebackAppliedMinor = minBigInt(cbMinor, avail);
  const netMinor = capturedMinor - refundAppliedMinor - chargebackAppliedMinor;

  const lastRefundWinner = refundedEntries[refundedEntries.length - 1]?.winner;
  if (capturedMinor > 0n && refundedMinor > capturedMinor && lastRefundWinner) {
    putAnom("over_refund", lastRefundWinner);
  }
  const lastCbWinner = cbEntries[cbEntries.length - 1]?.winner;
  if (capturedMinor > 0n && cbMinor > avail && lastCbWinner) {
    putAnom("over_chargeback", lastCbWinner);
  }
  if (capturedMinor > 0n) {
    for (const e of auth) {
      if (e.type === "payment.voided") putAnom("void_after_capture", e);
    }
  }
  if (capturedMinor === 0n) {
    for (const e of active) {
      if (e.type.startsWith("dispute.")) putAnom("dispute_without_capture", e);
    }
  }

  let state = "pending";
  if (capturedMinor > 0n && chargebackAppliedMinor > 0n) state = "charged_back";
  else if (
    capturedMinor > 0n &&
    dsps.entries.some((x) => x.summary.status === "opened")
  )
    state = "disputed";
  else if (capturedMinor > 0n && refundAppliedMinor === capturedMinor)
    state = "refunded";
  else if (capturedMinor > 0n && refundAppliedMinor > 0n)
    state = "partially_refunded";
  else if (capturedMinor > 0n) state = "captured";
  else if (authEff === "voided") state = "voided";
  else if (authEff === "authorized") state = "authorized";
  else if (
    authEff === "failed" ||
    (caps.entries.length > 0 &&
      caps.entries.every((x) => x.summary.status === "capture_failed"))
  )
    state = "failed";

  const sortedAnoms = [...anomalies.values()].sort((a, b) => {
    const r = (reasonOrder[a.reason] ?? 99) - (reasonOrder[b.reason] ?? 99);
    if (r !== 0) return r;
    return keyCmp(a.event, b.event) || byteCmp(a.externalId, b.externalId);
  });

  const firstEvent = all[0];
  const lastEvent = sliced[sliced.length - 1];
  if (!firstEvent || !lastEvent) {
    throw new Error("Cannot reference-project empty event set");
  }

  return {
    tenantId: firstEvent.tenantId,
    provider: firstEvent.provider,
    paymentRef: firstEvent.paymentRef,
    state,
    currency: primaryCurrency,
    currencyConflict,
    capturedMinor,
    refundAppliedMinor,
    refundAwaitingCaptureMinor,
    chargebackAppliedMinor,
    netMinor,
    captures: caps.entries.slice(0, 50).map((x) => x.summary),
    refunds: refs.entries.slice(0, 50).map((x) => x.summary),
    disputes: dsps.entries.slice(0, 50).map((x) => x.summary),
    capturesOmitted: Math.max(0, caps.entries.length - 50),
    refundsOmitted: Math.max(0, refs.entries.length - 50),
    disputesOmitted: Math.max(0, dsps.entries.length - 50),
    anomalies: sortedAnoms
      .slice(0, 50)
      .map(({ reason, externalId }) => ({ reason, externalId })),
    anomaliesOmitted: Math.max(0, sortedAnoms.length - 50),
    eventCount: all.length,
    projectedEventCount: sliced.length,
    projectionVersion: 1,
    lastEventAt: lastEvent.occurredAt,
  };
}

export const COMPARABLE_PAYMENT_KEYS = [
  "tenantId",
  "provider",
  "paymentRef",
  "state",
  "currency",
  "currencyConflict",
  "capturedMinor",
  "refundAppliedMinor",
  "refundAwaitingCaptureMinor",
  "chargebackAppliedMinor",
  "netMinor",
  "captures",
  "refunds",
  "disputes",
  "capturesOmitted",
  "refundsOmitted",
  "disputesOmitted",
  "anomalies",
  "anomaliesOmitted",
  "eventCount",
  "projectedEventCount",
  "projectionVersion",
  "lastEventAt",
] as const;

export const OPERATIONAL_PAYMENT_KEYS = [
  "_id",
  "stateVersion",
  "createdAt",
  "updatedAt",
] as const;
