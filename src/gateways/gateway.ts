import {
  type EventType,
  eventTypeRank,
  type Provider,
} from "../domain/catalog.ts";

export type GatewayNotification = {
  provider: Provider;
  body: Uint8Array;
  receivedAt: Date;
};

export type NormalizedAmount = {
  amountMinor: bigint | null;
  currency: string | null;
  captureRef?: string;
  refundRef?: string;
  disputeRef?: string;
};

export type NormalizedEvent = {
  provider: Provider;
  externalId: string;
  type: EventType;
  providerType: string;
  typeRank: number;
  occurredAt: Date;
  paymentRef: string;
  data: NormalizedAmount | null;
};

export interface PaymentGateway {
  readonly provider: Provider;
  normalize(input: GatewayNotification): NormalizedEvent[];
}

export const MAX_FUTURE_SKEW_MS = 5 * 60 * 1000;
export const MIN_OCCURRED_AT_MS = Date.UTC(2010, 0, 1, 0, 0, 0);

const strictIsoTimestampPattern =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/;

/**
 * Parses an ISO-8601 timestamp while rejecting impossible calendar dates
 * (e.g. 2026-02-30 rolling over to 2026-03-02) and instants before 2010-01-01Z.
 */
export function parseStrictIsoTimestamp(raw: string, field: string): Date {
  if (typeof raw !== "string") {
    throw new Error(`Invalid ${field}`);
  }
  const match = strictIsoTimestampPattern.exec(raw);
  if (!match) {
    throw new Error(`Invalid ${field}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const offsetHour = match[10] ? Number(match[10]) : 0;
  const offsetMinute = match[11] ? Number(match[11]) : 0;

  if (month < 1 || month > 12) {
    throw new Error(`Invalid ${field}: month out of range`);
  }
  const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day < 1 || day > maxDay) {
    throw new Error(`Invalid ${field}: calendar day out of range`);
  }
  if (
    hour > 23 ||
    minute > 59 ||
    second > 59 ||
    offsetHour > 23 ||
    offsetMinute > 59
  ) {
    throw new Error(`Invalid ${field}: time out of range`);
  }

  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid ${field}`);
  }
  if (parsed.getTime() < MIN_OCCURRED_AT_MS) {
    throw new Error(`Invalid ${field}: before 2010-01-01T00:00:00Z`);
  }
  return parsed;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function assertValidText255(value: string, field: string): string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 255 ||
    hasControlChar(value)
  ) {
    throw new Error(`Invalid ${field}: expected 1-255 non-control characters`);
  }
  return value;
}

export function assertNotTooFarInFuture(
  occurredAt: Date,
  receivedAt: Date,
): void {
  if (occurredAt.getTime() > receivedAt.getTime() + MAX_FUTURE_SKEW_MS) {
    throw new Error("Event occurredAt exceeds 5-minute future limit");
  }
}

export function unsupportedNotification(input: {
  provider: Provider;
  externalId: string;
  providerType: string;
  occurredAt: Date;
  paymentRef: string;
}): NormalizedEvent {
  return {
    provider: input.provider,
    externalId: input.externalId,
    type: "provider.unsupported",
    providerType: input.providerType,
    typeRank: eventTypeRank["provider.unsupported"],
    occurredAt: input.occurredAt,
    paymentRef: input.paymentRef,
    data: null,
  };
}
