import {
  type AnomalyReason,
  type EventType,
  eventTypeRank,
  type PaymentState,
  type Provider,
} from "./catalog.ts";

export const PROJECTION_VERSION = 1;
export const MAX_PROJECTED_EVENTS = 200;
export const MAX_DISPLAYED_IDENTITIES = 50;
export const MAX_DISPLAYED_EXTERNAL_IDS = 20;
export const MAX_DISPLAYED_ANOMALIES = 50;

export const anomalyReasonRank: Record<AnomalyReason, number> = {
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

export type ProjectableEvent = {
  tenantId: string;
  connectionId?: string;
  provider: Provider;
  paymentRef: string;
  externalId: string;
  type: EventType;
  providerType: string;
  typeRank?: number;
  occurredAt: Date;
  data: {
    amountMinor: bigint | null;
    currency: string | null;
    captureRef?: string;
    refundRef?: string;
    disputeRef?: string;
  } | null;
};

export type CaptureStatus = "captured" | "capture_failed" | "capture_pending";
export type RefundStatus =
  "refunded" | "refund_pending" | "refund_failed" | "refund_reversed";
export type DisputeStatus =
  "opened" | "chargeback" | "chargeback_reversed" | "resolved";

export type ProjectedIdentity<S extends string> = {
  ref: string;
  status: S;
  amountMinor: bigint;
  externalIds: string[];
  externalIdsOmitted: number;
};

export type ProjectedAnomaly = {
  reason: AnomalyReason;
  externalId: string;
};

export type PaymentProjection = {
  tenantId: string;
  provider: Provider;
  paymentRef: string;
  state: PaymentState;
  currency: string | null;
  currencyConflict: boolean;
  capturedMinor: bigint;
  refundAppliedMinor: bigint;
  refundAwaitingCaptureMinor: bigint;
  chargebackAppliedMinor: bigint;
  netMinor: bigint;
  captures: ProjectedIdentity<CaptureStatus>[];
  refunds: ProjectedIdentity<RefundStatus>[];
  disputes: ProjectedIdentity<DisputeStatus>[];
  capturesOmitted: number;
  refundsOmitted: number;
  disputesOmitted: number;
  anomalies: ProjectedAnomaly[];
  anomaliesOmitted: number;
  eventCount: number;
  projectedEventCount: number;
  projectionVersion: number;
  lastEventAt: Date;
};

function compareBytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function rankOf(event: ProjectableEvent): number {
  return event.typeRank ?? eventTypeRank[event.type];
}

/**
 * Total deterministic ordering key K = (occurredAt, typeRank, providerType, externalId)
 * with UTF-8 byte comparison for strings. Arrival time never participates.
 */
export function compareEventKeys(
  a: ProjectableEvent,
  b: ProjectableEvent,
): number {
  const timeDiff = a.occurredAt.getTime() - b.occurredAt.getTime();
  if (timeDiff !== 0) {
    return timeDiff;
  }
  const rankDiff = rankOf(a) - rankOf(b);
  if (rankDiff !== 0) {
    return rankDiff;
  }
  const providerTypeDiff = compareBytes(a.providerType, b.providerType);
  if (providerTypeDiff !== 0) {
    return providerTypeDiff;
  }
  const externalIdDiff = compareBytes(a.externalId, b.externalId);
  if (externalIdDiff !== 0) {
    return externalIdDiff;
  }
  return compareBytes(a.connectionId ?? "", b.connectionId ?? "");
}

type InternalAnomaly = {
  reason: AnomalyReason;
  externalId: string;
  event: ProjectableEvent;
};

type IdentityResult<S extends string> = {
  summary: ProjectedIdentity<S>;
  firstEvent: ProjectableEvent;
  lastDominantEvent: ProjectableEvent;
  rawAmountMinor: bigint;
  anomalies: InternalAnomaly[];
};

function resolveIdentityGroup<S extends string>(
  events: ProjectableEvent[],
  ref: string,
  statusFor: (type: EventType) => S,
  dominance: Record<S, number>,
  hasCurrency: boolean,
): IdentityResult<S> {
  const sorted = [...events].sort(compareEventKeys);
  const firstEvent = sorted[0] as ProjectableEvent;
  let maxDominance = -1;
  for (const event of sorted) {
    const score = dominance[statusFor(event.type)];
    if (score > maxDominance) {
      maxDominance = score;
    }
  }
  const dominantEvents = sorted.filter(
    (event) => dominance[statusFor(event.type)] === maxDominance,
  );
  const lastDominantEvent = dominantEvents[
    dominantEvents.length - 1
  ] as ProjectableEvent;
  const effectiveStatus = statusFor(lastDominantEvent.type);

  const anomalies: InternalAnomaly[] = [];
  let prevAmount: bigint | null | undefined;
  for (const event of dominantEvents) {
    const currentAmount = event.data?.amountMinor ?? null;
    if (prevAmount !== undefined && currentAmount !== prevAmount) {
      anomalies.push({
        reason: "amount_conflict",
        externalId: event.externalId,
        event,
      });
    }
    prevAmount = currentAmount;
  }

  const winningAmount = lastDominantEvent.data?.amountMinor ?? null;
  let rawAmountMinor = 0n;
  if (winningAmount === null) {
    anomalies.push({
      reason: "missing_amount",
      externalId: lastDominantEvent.externalId,
      event: lastDominantEvent,
    });
  } else if (hasCurrency) {
    rawAmountMinor = winningAmount;
  }

  const distinctExternalIds: string[] = [];
  const seenExternalIds = new Set<string>();
  for (const event of sorted) {
    if (!seenExternalIds.has(event.externalId)) {
      seenExternalIds.add(event.externalId);
      distinctExternalIds.push(event.externalId);
    }
  }
  const externalIds = distinctExternalIds.slice(0, MAX_DISPLAYED_EXTERNAL_IDS);
  const externalIdsOmitted = Math.max(
    0,
    distinctExternalIds.length - MAX_DISPLAYED_EXTERNAL_IDS,
  );

  return {
    summary: {
      ref,
      status: effectiveStatus,
      amountMinor: rawAmountMinor,
      externalIds,
      externalIdsOmitted,
    },
    firstEvent,
    lastDominantEvent,
    rawAmountMinor,
    anomalies,
  };
}

function sortAndTrimIdentities<S extends string>(
  items: IdentityResult<S>[],
): { list: ProjectedIdentity<S>[]; omitted: number } {
  const ordered = [...items].sort((a, b) => {
    const keyDiff = compareEventKeys(a.firstEvent, b.firstEvent);
    if (keyDiff !== 0) {
      return keyDiff;
    }
    return compareBytes(a.summary.ref, b.summary.ref);
  });
  const list = ordered
    .slice(0, MAX_DISPLAYED_IDENTITIES)
    .map((item) => item.summary);
  return {
    list,
    omitted: Math.max(0, ordered.length - MAX_DISPLAYED_IDENTITIES),
  };
}

const captureDominance: Record<CaptureStatus, number> = {
  capture_pending: 1,
  captured: 2,
  capture_failed: 3,
};

const refundDominance: Record<RefundStatus, number> = {
  refund_pending: 1,
  refunded: 2,
  refund_failed: 3,
  refund_reversed: 3,
};

const disputeDominance: Record<DisputeStatus, number> = {
  opened: 1,
  resolved: 2,
  chargeback: 3,
  chargeback_reversed: 4,
};

function captureStatusFor(type: EventType): CaptureStatus {
  if (type === "payment.captured") return "captured";
  if (type === "payment.capture_failed") return "capture_failed";
  return "capture_pending";
}

function refundStatusFor(type: EventType): RefundStatus {
  if (type === "payment.refunded") return "refunded";
  if (type === "payment.refund_failed") return "refund_failed";
  if (type === "payment.refund_reversed") return "refund_reversed";
  return "refund_pending";
}

function disputeStatusFor(type: EventType): DisputeStatus {
  if (type === "dispute.chargeback") return "chargeback";
  if (type === "dispute.chargeback_reversed") return "chargeback_reversed";
  if (type === "dispute.resolved") return "resolved";
  return "opened";
}

function groupByRef(
  events: ProjectableEvent[],
  pickRef: (event: ProjectableEvent) => string,
): Map<string, ProjectableEvent[]> {
  const map = new Map<string, ProjectableEvent[]>();
  for (const event of events) {
    const ref = pickRef(event);
    const list = map.get(ref);
    if (list) {
      list.push(event);
    } else {
      map.set(ref, [event]);
    }
  }
  return map;
}

/**
 * Pure canonical convergence projection over a payment's distinct events.
 * Produces identical output regardless of arrival order or duplicate events.
 */
export function projectPayment(
  inputEvents: readonly ProjectableEvent[],
  options?: { totalEventCount?: number },
): PaymentProjection {
  const supported = inputEvents.filter(
    (event) => event.type !== "provider.unsupported",
  );
  if (supported.length === 0) {
    throw new Error("Cannot project payment with zero supported events");
  }

  const deduped = new Map<string, ProjectableEvent>();
  for (const event of supported) {
    const dedupeKey = `${event.connectionId ?? ""}\0${event.externalId}`;
    if (!deduped.has(dedupeKey)) {
      deduped.set(dedupeKey, event);
    }
  }

  const sortedAll = [...deduped.values()].sort(compareEventKeys);
  const firstMeta = sortedAll[0] as ProjectableEvent;
  const eventCount = Math.max(
    options?.totalEventCount ?? sortedAll.length,
    sortedAll.length,
  );
  const projected = sortedAll.slice(0, MAX_PROJECTED_EVENTS);
  const projectedEventCount = projected.length;
  const lastProjected = projected[projected.length - 1] as ProjectableEvent;

  const anomalyMap = new Map<string, InternalAnomaly>();
  const addAnomaly = (reason: AnomalyReason, event: ProjectableEvent): void => {
    const key = `${reason}\0${event.externalId}`;
    const existing = anomalyMap.get(key);
    if (!existing || compareEventKeys(event, existing.event) < 0) {
      anomalyMap.set(key, { reason, externalId: event.externalId, event });
    }
  };

  if (sortedAll.length > MAX_PROJECTED_EVENTS) {
    const overflow = sortedAll[MAX_PROJECTED_EVENTS] as ProjectableEvent;
    addAnomaly("too_many_events", overflow);
  }

  // Payment currency: first in K among authorized/captured with non-null currency;
  // fallback to first in K of any projected type with non-null currency.
  let currency: string | null = null;
  for (const event of projected) {
    if (
      (event.type === "payment.authorized" ||
        event.type === "payment.captured") &&
      event.data?.currency
    ) {
      currency = event.data.currency;
      break;
    }
  }
  if (currency === null) {
    for (const event of projected) {
      if (event.data?.currency) {
        currency = event.data.currency;
        break;
      }
    }
  }

  let currencyConflict = false;
  const activeEvents: ProjectableEvent[] = [];
  for (const event of projected) {
    const eventCurrency = event.data?.currency ?? null;
    if (
      currency !== null &&
      eventCurrency !== null &&
      eventCurrency !== currency
    ) {
      currencyConflict = true;
      addAnomaly("currency_mismatch", event);
      continue;
    }
    activeEvents.push(event);
  }

  // Authorization group
  const authEvents = activeEvents.filter(
    (event) =>
      event.type === "payment.authorized" ||
      event.type === "payment.failed" ||
      event.type === "payment.voided",
  );
  const hasVoided = authEvents.some((event) => event.type === "payment.voided");
  const firstAuthorized = authEvents.find(
    (event) => event.type === "payment.authorized",
  );
  const hasFailed = authEvents.some((event) => event.type === "payment.failed");

  let authEffective: "none" | "authorized" | "failed" | "voided" = "none";
  if (hasVoided) {
    authEffective = "voided";
  } else if (firstAuthorized) {
    authEffective = "authorized";
  } else if (hasFailed) {
    authEffective = "failed";
  }

  if (firstAuthorized) {
    for (const event of authEvents) {
      if (
        event.type === "payment.failed" &&
        compareEventKeys(event, firstAuthorized) > 0
      ) {
        addAnomaly("failure_after_success", event);
      }
    }
  }

  // Captures group
  const hasCurrency = currency !== null;
  const captureGroups = groupByRef(
    activeEvents.filter(
      (event) =>
        event.type === "payment.capture_pending" ||
        event.type === "payment.captured" ||
        event.type === "payment.capture_failed",
    ),
    (event) => event.data?.captureRef ?? event.paymentRef,
  );
  const captureResults: IdentityResult<CaptureStatus>[] = [];
  let capturedMinor = 0n;
  for (const [ref, items] of captureGroups.entries()) {
    const result = resolveIdentityGroup(
      items,
      ref,
      captureStatusFor,
      captureDominance,
      hasCurrency,
    );
    captureResults.push(result);
    for (const anomaly of result.anomalies) {
      addAnomaly(anomaly.reason, anomaly.event);
    }
    if (result.summary.status === "captured") {
      capturedMinor += result.rawAmountMinor;
    }
  }

  // Refunds group
  const refundGroups = groupByRef(
    activeEvents.filter(
      (event) =>
        event.type === "payment.refund_pending" ||
        event.type === "payment.refunded" ||
        event.type === "payment.refund_failed" ||
        event.type === "payment.refund_reversed",
    ),
    (event) => event.data?.refundRef ?? event.paymentRef,
  );
  const refundResults: IdentityResult<RefundStatus>[] = [];
  let refundedMinor = 0n;
  let lastRefundedEvent: ProjectableEvent | undefined;
  for (const [ref, items] of refundGroups.entries()) {
    const result = resolveIdentityGroup(
      items,
      ref,
      refundStatusFor,
      refundDominance,
      hasCurrency,
    );
    refundResults.push(result);
    for (const anomaly of result.anomalies) {
      addAnomaly(anomaly.reason, anomaly.event);
    }
    if (result.summary.status === "refunded") {
      refundedMinor += result.rawAmountMinor;
      if (
        !lastRefundedEvent ||
        compareEventKeys(result.lastDominantEvent, lastRefundedEvent) > 0
      ) {
        lastRefundedEvent = result.lastDominantEvent;
      }
    }
  }

  // Disputes group
  const disputeGroups = groupByRef(
    activeEvents.filter(
      (event) =>
        event.type === "dispute.opened" ||
        event.type === "dispute.chargeback" ||
        event.type === "dispute.chargeback_reversed" ||
        event.type === "dispute.resolved",
    ),
    (event) => event.data?.disputeRef ?? event.paymentRef,
  );
  const disputeResults: IdentityResult<DisputeStatus>[] = [];
  let chargedBackMinor = 0n;
  let hasOpenDispute = false;
  let lastChargebackEvent: ProjectableEvent | undefined;
  for (const [ref, items] of disputeGroups.entries()) {
    const result = resolveIdentityGroup(
      items,
      ref,
      disputeStatusFor,
      disputeDominance,
      hasCurrency,
    );
    disputeResults.push(result);
    for (const anomaly of result.anomalies) {
      addAnomaly(anomaly.reason, anomaly.event);
    }
    if (result.summary.status === "opened") {
      hasOpenDispute = true;
    }
    if (result.summary.status === "chargeback") {
      chargedBackMinor += result.rawAmountMinor;
      if (
        !lastChargebackEvent ||
        compareEventKeys(result.lastDominantEvent, lastChargebackEvent) > 0
      ) {
        lastChargebackEvent = result.lastDominantEvent;
      }
    }
  }

  const refundAppliedMinor =
    refundedMinor < capturedMinor ? refundedMinor : capturedMinor;
  const refundAwaitingCaptureMinor = refundedMinor - refundAppliedMinor;
  const availableForChargeback = capturedMinor - refundAppliedMinor;
  const chargebackAppliedMinor =
    chargedBackMinor < availableForChargeback
      ? chargedBackMinor
      : availableForChargeback;
  const netMinor = capturedMinor - refundAppliedMinor - chargebackAppliedMinor;

  if (
    capturedMinor > 0n &&
    refundedMinor > capturedMinor &&
    lastRefundedEvent
  ) {
    addAnomaly("over_refund", lastRefundedEvent);
  }
  if (
    capturedMinor > 0n &&
    chargedBackMinor > availableForChargeback &&
    lastChargebackEvent
  ) {
    addAnomaly("over_chargeback", lastChargebackEvent);
  }
  if (capturedMinor > 0n) {
    for (const event of authEvents) {
      if (event.type === "payment.voided") {
        addAnomaly("void_after_capture", event);
      }
    }
  }
  if (capturedMinor === 0n) {
    for (const event of activeEvents) {
      if (
        event.type === "dispute.opened" ||
        event.type === "dispute.chargeback" ||
        event.type === "dispute.chargeback_reversed" ||
        event.type === "dispute.resolved"
      ) {
        addAnomaly("dispute_without_capture", event);
      }
    }
  }

  let state: PaymentState;
  if (capturedMinor > 0n && chargebackAppliedMinor > 0n) {
    state = "charged_back";
  } else if (capturedMinor > 0n && hasOpenDispute) {
    state = "disputed";
  } else if (capturedMinor > 0n && refundAppliedMinor === capturedMinor) {
    state = "refunded";
  } else if (capturedMinor > 0n && refundAppliedMinor > 0n) {
    state = "partially_refunded";
  } else if (capturedMinor > 0n) {
    state = "captured";
  } else if (authEffective === "voided") {
    state = "voided";
  } else if (authEffective === "authorized") {
    state = "authorized";
  } else if (
    authEffective === "failed" ||
    (captureResults.length > 0 &&
      captureResults.every((c) => c.summary.status === "capture_failed"))
  ) {
    state = "failed";
  } else {
    state = "pending";
  }

  const capturesTrimmed = sortAndTrimIdentities(captureResults);
  const refundsTrimmed = sortAndTrimIdentities(refundResults);
  const disputesTrimmed = sortAndTrimIdentities(disputeResults);

  const sortedAnomalies = [...anomalyMap.values()].sort((a, b) => {
    const rankDiff = anomalyReasonRank[a.reason] - anomalyReasonRank[b.reason];
    if (rankDiff !== 0) {
      return rankDiff;
    }
    const keyDiff = compareEventKeys(a.event, b.event);
    if (keyDiff !== 0) {
      return keyDiff;
    }
    return compareBytes(a.externalId, b.externalId);
  });

  const anomalies = sortedAnomalies
    .slice(0, MAX_DISPLAYED_ANOMALIES)
    .map(({ reason, externalId }) => ({ reason, externalId }));
  const anomaliesOmitted = Math.max(
    0,
    sortedAnomalies.length - MAX_DISPLAYED_ANOMALIES,
  );

  return {
    tenantId: firstMeta.tenantId,
    provider: firstMeta.provider,
    paymentRef: firstMeta.paymentRef,
    state,
    currency,
    currencyConflict,
    capturedMinor,
    refundAppliedMinor,
    refundAwaitingCaptureMinor,
    chargebackAppliedMinor,
    netMinor,
    captures: capturesTrimmed.list,
    refunds: refundsTrimmed.list,
    disputes: disputesTrimmed.list,
    capturesOmitted: capturesTrimmed.omitted,
    refundsOmitted: refundsTrimmed.omitted,
    disputesOmitted: disputesTrimmed.omitted,
    anomalies,
    anomaliesOmitted,
    eventCount,
    projectedEventCount,
    projectionVersion: PROJECTION_VERSION,
    lastEventAt: lastProjected.occurredAt,
  };
}
