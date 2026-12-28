import { expect, test } from "vitest";
import { eventTypeRank, providers } from "../src/domain/catalog.ts";
import { normalizedEnvelope } from "../src/ingress/normalized-event.ts";

const receivedAt = new Date("2025-01-02T03:04:05Z");
const example = {
  provider: "stripe",
  externalId: "sample",
  paymentRef: "payment",
  providerType: "demo",
  type: "payment.captured",
  typeRank: eventTypeRank["payment.captured"],
  occurredAt: receivedAt,
  data: { captureRef: "C1", amountMinor: 1000000000000n, currency: "BRL" },
};
test("all gateways validate the normalized batch against the same receipt time", () => {
  for (const provider of providers) {
    const envelope = normalizedEnvelope(provider, receivedAt);
    const event = { ...example, provider };
    expect(envelope.safeParse([event]).success).toBe(true);
    for (const invalid of [
      { externalId: "" },
      { externalId: "a\u0000b" },
      { paymentRef: "a".repeat(256) },
      { paymentRef: "x\n" },
      { typeRank: 90 },
      { type: "unknown" },
      { provider: "other" },
      { occurredAt: new Date(0) },
      { occurredAt: new Date(NaN) },
      { occurredAt: new Date(receivedAt.getTime() + 300001) },
      ...[
        { amountMinor: -1n },
        { amountMinor: 1000000000001n },
        { amountMinor: 1.5 },
        { currency: "ZZZ" },
        { currency: "brl" },
        { captureRef: "" },
        { captureRef: undefined },
      ].map((patch) => ({ data: { ...event.data, ...patch } })),
    ])
      expect(
        envelope.safeParse([event, { ...event, ...invalid }]).success,
      ).toBe(false);
    for (const date of [
      new Date("2010-01-01T00:00:00Z"),
      new Date(receivedAt.getTime() + 300000),
    ]) {
      expect(
        envelope.safeParse([
          {
            ...event,
            occurredAt: date,
            data: { captureRef: "C1", currency: null, amountMinor: null },
          },
        ]).success,
      ).toBe(true);
    }
  }
});
