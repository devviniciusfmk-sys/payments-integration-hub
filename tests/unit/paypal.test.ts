import { describe, expect, test } from "vitest";
import { parseDecimalAmountToMinor } from "../../src/domain/money.ts";
import {
  generateSyntheticPayPalKeyPair,
  signPayPalFixture,
} from "../../src/providers/paypal/fixtures.ts";
import {
  isAllowedPayPalCertUrl,
  isWithinTolerance,
  PayPalGateway,
} from "../../src/providers/paypal/index.ts";

describe("PayPal webhook verification and normalization", () => {
  test("verifies raw body CRC32 + RSA-SHA256 and rejects re-serialized whitespace", async () => {
    const keys = generateSyntheticPayPalKeyPair();
    const gateway = new PayPalGateway();
    const event = {
      id: "WH-FIXTURE-001",
      create_time: "2026-12-26T12:00:00.000Z",
      event_type: "PAYMENT.CAPTURE.COMPLETED",
      resource: {
        id: "CAP-001",
        amount: { currency_code: "BRL", value: "250.00" },
        supplementary_data: {
          related_ids: { order_id: "ORD-001" },
        },
      },
    };
    const signed = signPayPalFixture({ event, keys });
    const resolver = (url: string) =>
      url === keys.certUrl ? keys.publicKeyPem : null;

    expect(
      await gateway.verify({
        rawBody: signed.rawBody,
        headers: signed.headers,
        webhookId: keys.webhookId,
        resolveCertificate: resolver,
      }),
    ).toMatchObject({ ok: true });

    const prettyBody = Buffer.from(JSON.stringify(event, null, 2), "utf8");
    expect(
      await gateway.verify({
        rawBody: prettyBody,
        headers: signed.headers,
        webhookId: keys.webhookId,
        resolveCertificate: resolver,
      }),
    ).toEqual({ ok: false, reason: "invalid_signature" });

    expect(
      await gateway.verify({
        rawBody: signed.rawBody,
        headers: signed.headers,
        webhookId: "WH-WRONG",
        resolveCertificate: resolver,
      }),
    ).toEqual({ ok: false, reason: "invalid_signature" });

    expect(
      await gateway.verify({
        rawBody: signed.rawBody,
        headers: { ...signed.headers, authAlgo: "SHA1withRSA" },
        webhookId: keys.webhookId,
        resolveCertificate: resolver,
      }),
    ).toEqual({ ok: false, reason: "unsupported_auth_algo" });
  });

  test("blocks SSRF certificate URLs strictly", async () => {
    const blocked = [
      "http://api.paypal.com/v1/notifications/certs/CERT-123",
      "https://evil.paypal.com/v1/notifications/certs/CERT-123",
      "https://169.254.169.254/latest/meta-data/",
      "https://api.paypal.com:8443/v1/notifications/certs/CERT-123",
      "https://user:pass@api.paypal.com/v1/notifications/certs/CERT-123",
      "https://api.paypal.com/v1/notifications/certs/../other",
      "https://api.paypal.com/v1/notifications/certs/CERT-123?redirect=http://127.0.0.1",
      "https://api.paypal.com/v2/checkout/orders/123",
    ];
    for (const url of blocked) {
      expect(isAllowedPayPalCertUrl(url)).toBe(false);
    }
    expect(
      isAllowedPayPalCertUrl(
        "https://api.paypal.com/v1/notifications/certs/CERT-360caa42-fca2a594-ab66f33d",
      ),
    ).toBe(true);
    expect(
      isAllowedPayPalCertUrl(
        "https://api.sandbox.paypal.com/v1/notifications/certs/CERT-00000000-00000000",
      ),
    ).toBe(true);
  });

  test("parses decimal amounts without floating point across currency exponents", () => {
    expect(parseDecimalAmountToMinor("250.00", "BRL", "paypal")).toBe(25000n);
    expect(parseDecimalAmountToMinor("19.99", "USD", "paypal")).toBe(1999n);
    expect(parseDecimalAmountToMinor("19.9", "EUR", "paypal")).toBe(1990n);
    expect(parseDecimalAmountToMinor("500", "JPY", "paypal")).toBe(500n);
    expect(parseDecimalAmountToMinor("1200", "HUF", "paypal")).toBe(1200n);
    expect(parseDecimalAmountToMinor("300", "TWD", "paypal")).toBe(300n);
    expect(parseDecimalAmountToMinor("1.234", "KWD", "paypal")).toBe(1234n);

    expect(() => parseDecimalAmountToMinor("10.5", "JPY", "paypal")).toThrow();
    expect(() => parseDecimalAmountToMinor("1e5", "USD", "paypal")).toThrow();
    expect(() => parseDecimalAmountToMinor("-1.00", "USD", "paypal")).toThrow();
    expect(() => parseDecimalAmountToMinor("1.234", "USD", "paypal")).toThrow();
  });

  test("checks transmission timestamp tolerance helper", () => {
    const now = new Date("2026-12-26T12:00:00Z");
    expect(isWithinTolerance("2026-12-26T11:57:00Z", now, 300)).toBe(true);
    expect(isWithinTolerance("2026-12-26T11:50:00Z", now, 300)).toBe(false);
    expect(isWithinTolerance("not-a-date", now, 300)).toBe(false);
  });

  test("normalizes PayPal lifecycle events and unsupported codes", () => {
    const gateway = new PayPalGateway();
    const cases: Array<{
      event_type: string;
      expected: string;
      resource: Record<string, unknown>;
    }> = [
      {
        event_type: "PAYMENT.AUTHORIZATION.CREATED",
        expected: "payment.authorized",
        resource: {
          id: "AUTH-1",
          amount: { currency_code: "USD", value: "10.00" },
          supplementary_data: { related_ids: { order_id: "ORD-1" } },
        },
      },
      {
        event_type: "PAYMENT.AUTHORIZATION.VOIDED",
        expected: "payment.voided",
        resource: {
          id: "AUTH-1",
          supplementary_data: { related_ids: { order_id: "ORD-1" } },
        },
      },
      {
        event_type: "PAYMENT.CAPTURE.PENDING",
        expected: "payment.capture_pending",
        resource: {
          id: "CAP-1",
          amount: { currency_code: "USD", value: "10.00" },
          supplementary_data: { related_ids: { order_id: "ORD-1" } },
        },
      },
      {
        event_type: "PAYMENT.CAPTURE.COMPLETED",
        expected: "payment.captured",
        resource: {
          id: "CAP-1",
          amount: { currency_code: "USD", value: "10.00" },
          supplementary_data: { related_ids: { order_id: "ORD-1" } },
        },
      },
      {
        event_type: "PAYMENT.CAPTURE.DENIED",
        expected: "payment.capture_failed",
        resource: {
          id: "CAP-1",
          amount: { currency_code: "USD", value: "10.00" },
          supplementary_data: { related_ids: { order_id: "ORD-1" } },
        },
      },
      {
        event_type: "PAYMENT.CAPTURE.REFUNDED",
        expected: "payment.refunded",
        resource: {
          id: "REF-1",
          amount: { currency_code: "USD", value: "3.00" },
          supplementary_data: { related_ids: { order_id: "ORD-1" } },
        },
      },
      {
        event_type: "PAYMENT.CAPTURE.REVERSED",
        expected: "dispute.chargeback",
        resource: {
          id: "CAP-1",
          amount: { currency_code: "USD", value: "10.00" },
          supplementary_data: { related_ids: { order_id: "ORD-1" } },
        },
      },
      {
        event_type: "CUSTOMER.DISPUTE.CREATED",
        expected: "dispute.opened",
        resource: {
          dispute_id: "PP-D-1",
          disputed_transactions: [{ seller_transaction_id: "ORD-1" }],
        },
      },
      {
        event_type: "CUSTOMER.DISPUTE.RESOLVED",
        expected: "dispute.resolved",
        resource: {
          dispute_id: "PP-D-1",
          disputed_transactions: [{ seller_transaction_id: "ORD-1" }],
        },
      },
      {
        event_type: "BILLING.SUBSCRIPTION.CREATED",
        expected: "provider.unsupported",
        resource: {
          id: "SUB-1",
          supplementary_data: { related_ids: { order_id: "ORD-SUB-1" } },
        },
      },
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const entry = cases[i];
      if (!entry) continue;
      const body = Buffer.from(
        JSON.stringify({
          id: `WH-FIXTURE-${String(i).padStart(4, "0")}`,
          create_time: "2026-12-26T12:00:00Z",
          event_type: entry.event_type,
          resource: entry.resource,
        }),
        "utf8",
      );
      const [normalized] = gateway.normalize({
        provider: "paypal",
        body,
        receivedAt: new Date("2026-12-26T12:00:01Z"),
      });
      expect(normalized?.type).toBe(entry.expected);
      if (entry.expected === "provider.unsupported") {
        expect(normalized?.data).toBeNull();
      } else if (entry.event_type === "PAYMENT.CAPTURE.COMPLETED") {
        expect(normalized?.paymentRef).toBe("ORD-1");
        expect(normalized?.data).toEqual({
          amountMinor: 1000n,
          currency: "USD",
          captureRef: "CAP-1",
        });
      }
    }
  });
});
