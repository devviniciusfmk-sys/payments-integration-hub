import { expect, test } from "vitest";
import { endpointCanDeliver } from "../src/domain/catalog.ts";
import { unsupportedNotification } from "../src/gateways/gateway.ts";

test("an unknown gateway code is audit-only", () => {
  const event = unsupportedNotification({
    provider: "adyen",
    externalId: "psp:SECOND_CHARGEBACK:true",
    providerType: "SECOND_CHARGEBACK",
    occurredAt: new Date("2026-12-26T00:00:00Z"),
    paymentRef: "pay_fixture_1",
  });
  expect(event.type).toBe("provider.unsupported");
  expect(event.typeRank).toBe(90);
  expect(event.data).toBeNull();
  expect(endpointCanDeliver(event.type)).toBe(false);
});
