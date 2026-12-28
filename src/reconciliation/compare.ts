import { type Document, Long } from "mongodb";
import type { PaymentState } from "../domain/catalog.ts";
import type { FakePayment } from "./gateway.ts";

export type Projection = {
  paymentRef: string;
  state: PaymentState;
  capturedMinor: Long;
  currency: string | null;
  currencyConflict: boolean;
  lastEventAt: Date;
};

export type Difference = {
  kind:
    | "missing_in_hub"
    | "missing_in_gateway"
    | "status_mismatch"
    | "amount_mismatch";
  expected: Document;
  found: Document;
};

const comparable = new Set<PaymentState>([
  "captured",
  "partially_refunded",
  "refunded",
  "disputed",
  "charged_back",
]);

export function compare(
  provider: FakePayment["provider"],
  gateway: FakePayment | undefined,
  hub: Projection | undefined,
): Difference[] {
  if (!gateway) {
    if (!hub) return [];
    return [
      {
        kind: "missing_in_gateway",
        expected: {},
        found: {
          provider,
          state: hub.state,
          amountMinor: hub.capturedMinor,
          currency: hub.currency,
          currencyConflict: hub.currencyConflict,
        },
      },
    ];
  }

  const identity = { provider, connectionId: gateway.connectionId };
  const amountMinor = Long.fromNumber(gateway.amountMinor);
  if (!hub)
    return [
      {
        kind: "missing_in_hub",
        expected: { ...gateway, ...identity, amountMinor },
        found: {},
      },
    ];

  const results: Difference[] = [];
  if (hub.state !== gateway.status) {
    results.push({
      kind: "status_mismatch",
      expected: { ...identity, state: gateway.status },
      found: { provider, state: hub.state },
    });
  }
  const captured = comparable.has(gateway.status);
  const wrongAmount = captured && !hub.capturedMinor.equals(amountMinor);
  const wrongCurrency =
    hub.currencyConflict ||
    (hub.currency === null ? captured : hub.currency !== gateway.currency);
  if (wrongAmount || wrongCurrency) {
    results.push({
      kind: "amount_mismatch",
      expected: { ...identity, amountMinor, currency: gateway.currency },
      found: {
        provider,
        amountMinor: hub.capturedMinor,
        currency: hub.currency,
        currencyConflict: hub.currencyConflict,
      },
    });
  }
  return results;
}
