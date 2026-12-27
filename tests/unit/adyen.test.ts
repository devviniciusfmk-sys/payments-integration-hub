import { describe, expect, test } from "vitest";
import {
  buildSignedAdyenBody,
  buildSignedAdyenItem,
  generateSyntheticAdyenKey,
} from "../../src/providers/adyen/fixtures.ts";
import {
  ADYEN_ACKNOWLEDGMENT,
  AdyenGateway,
  adyenSigningString,
  computeAdyenHmac,
  verifyAdyenNotification,
} from "../../src/providers/adyen/index.ts";

describe("Adyen webhook verification and normalization", () => {
  test("verifies valid signature and normalizes AUTHORISATION true", () => {
    const key = generateSyntheticAdyenKey();
    const item = buildSignedAdyenItem(
      {
        pspReference: "8512345678900001",
        eventCode: "AUTHORISATION",
        success: "true",
        amount: { currency: "BRL", value: 2590 },
      },
      key,
    );
    const body = buildSignedAdyenBody([item]);
    const gateway = new AdyenGateway();

    expect(gateway.verify(body, key)).toMatchObject({ ok: true });
    const [event] = gateway.normalize({
      provider: "adyen",
      body,
      receivedAt: new Date("2026-12-26T12:00:05Z"),
    });
    expect(event).toMatchObject({
      provider: "adyen",
      externalId: "8512345678900001:AUTHORISATION:true",
      type: "payment.authorized",
      providerType: "AUTHORISATION",
      typeRank: 10,
      paymentRef: "8512345678900001",
      data: { amountMinor: 2590n, currency: "BRL" },
    });
  });

  test("distinguishes AUTHORISATION success=false and success=true by externalId", () => {
    const key = generateSyntheticAdyenKey();
    const failed = buildSignedAdyenItem(
      {
        pspReference: "8512345678900002",
        eventCode: "AUTHORISATION",
        success: "false",
      },
      key,
    );
    const ok = buildSignedAdyenItem(
      {
        pspReference: "8512345678900002",
        eventCode: "AUTHORISATION",
        success: "true",
      },
      key,
    );
    const gateway = new AdyenGateway();
    const events = gateway.normalize({
      provider: "adyen",
      body: buildSignedAdyenBody([failed, ok]),
      receivedAt: new Date("2026-12-26T12:00:05Z"),
    });
    expect(events.map((e) => e.externalId)).toEqual([
      "8512345678900002:AUTHORISATION:false",
      "8512345678900002:AUTHORISATION:true",
    ]);
    expect(events.map((e) => e.type)).toEqual([
      "payment.failed",
      "payment.authorized",
    ]);
  });

  test("matches official NotificationRequestItem signing string without escaping", () => {
    const key = generateSyntheticAdyenKey();
    const item = {
      pspReference: "psp:1",
      originalReference: "",
      merchantAccountCode: "Merchant\\A",
      merchantReference: "Order:1",
      eventCode: "AUTHORISATION",
      eventDate: "2026-12-26T12:00:00Z",
      success: "true",
      amount: { currency: "EUR", value: 1130 },
    };
    expect(adyenSigningString(item)).toBe(
      "psp:1::Merchant\\A:Order:1:1130:EUR:AUTHORISATION:true",
    );
    const sig = computeAdyenHmac(item, key);
    const body = buildSignedAdyenBody([
      { ...item, additionalData: { hmacSignature: sig } },
    ]);
    expect(verifyAdyenNotification(body, key)).toMatchObject({ ok: true });
  });

  test("rejects tampered amount, missing signature, wrong key, and malformed hex key", () => {
    const key = generateSyntheticAdyenKey();
    const item = buildSignedAdyenItem(
      { amount: { currency: "USD", value: 1000 } },
      key,
    );
    const tampered = { ...item, amount: { currency: "USD", value: 1 } };
    expect(
      verifyAdyenNotification(buildSignedAdyenBody([tampered]), key),
    ).toEqual({
      ok: false,
      reason: "invalid_signature",
    });

    const missing = { ...item, additionalData: {} };
    expect(
      verifyAdyenNotification(buildSignedAdyenBody([missing]), key),
    ).toEqual({
      ok: false,
      reason: "missing_signature",
    });

    const otherKey = generateSyntheticAdyenKey();
    expect(
      verifyAdyenNotification(buildSignedAdyenBody([item]), otherKey),
    ).toEqual({
      ok: false,
      reason: "invalid_signature",
    });

    expect(
      verifyAdyenNotification(buildSignedAdyenBody([item]), "ZZZZ"),
    ).toEqual({
      ok: false,
      reason: "invalid_key",
    });
    expect(
      verifyAdyenNotification(buildSignedAdyenBody([item]), "abc"),
    ).toEqual({
      ok: false,
      reason: "invalid_key",
    });
  });

  test("rejects entire multi-item batch when one item has invalid signature", () => {
    const key = generateSyntheticAdyenKey();
    const valid = buildSignedAdyenItem({ pspReference: "881" }, key);
    const bad = {
      ...buildSignedAdyenItem({ pspReference: "882" }, key),
      success: "false",
    };
    const body = buildSignedAdyenBody([valid, bad]);
    expect(verifyAdyenNotification(body, key)).toEqual({
      ok: false,
      reason: "invalid_signature",
    });
  });

  test("maps capture, refund, dispute lifecycle, unsupported, and currency variants", () => {
    const key = generateSyntheticAdyenKey();
    const items = [
      buildSignedAdyenItem(
        {
          pspReference: "cap_1",
          originalReference: "pay_1",
          eventCode: "CAPTURE",
          success: "true",
          amount: { currency: "CLP", value: 10000 },
        },
        key,
      ),
      buildSignedAdyenItem(
        {
          pspReference: "cap_1",
          originalReference: "pay_1",
          eventCode: "CAPTURE_FAILED",
          success: "true",
          amount: { currency: "JPY", value: 500 },
        },
        key,
      ),
      buildSignedAdyenItem(
        {
          pspReference: "ref_1",
          originalReference: "pay_1",
          eventCode: "REFUND",
          success: "true",
          amount: { currency: "KWD", value: 1250 },
        },
        key,
      ),
      buildSignedAdyenItem(
        {
          pspReference: "ref_1",
          originalReference: "pay_1",
          eventCode: "REFUND_FAILED",
          success: "true",
          amount: { currency: "KWD", value: 1250 },
        },
        key,
      ),
      buildSignedAdyenItem(
        {
          pspReference: "ref_2",
          originalReference: "pay_1",
          eventCode: "REFUNDED_REVERSED",
          success: "true",
          amount: { currency: "EUR", value: 300 },
        },
        key,
      ),
      buildSignedAdyenItem(
        {
          pspReference: "dsp_1",
          originalReference: "pay_1",
          eventCode: "NOTIFICATION_OF_CHARGEBACK",
          success: "true",
          amount: { currency: "EUR", value: 1000 },
        },
        key,
      ),
      buildSignedAdyenItem(
        {
          pspReference: "dsp_1",
          originalReference: "pay_1",
          eventCode: "CHARGEBACK",
          success: "true",
          amount: { currency: "EUR", value: 1000 },
        },
        key,
      ),
      buildSignedAdyenItem(
        {
          pspReference: "dsp_1",
          originalReference: "pay_1",
          eventCode: "CHARGEBACK_REVERSED",
          success: "true",
          amount: { currency: "EUR", value: 1000 },
        },
        key,
      ),
      buildSignedAdyenItem(
        {
          pspReference: "dsp_1",
          originalReference: "pay_1",
          eventCode: "SECOND_CHARGEBACK",
          success: "true",
          amount: { currency: "EUR", value: 1000 },
        },
        key,
      ),
    ];
    const body = buildSignedAdyenBody(items);
    const gateway = new AdyenGateway();
    expect(gateway.verify(body, key)).toMatchObject({ ok: true });
    const events = gateway.normalize({
      provider: "adyen",
      body,
      receivedAt: new Date("2026-12-26T12:00:00Z"),
    });
    expect(events.map((e) => e.type)).toEqual([
      "payment.captured",
      "payment.capture_failed",
      "payment.refunded",
      "payment.refund_failed",
      "payment.refund_reversed",
      "dispute.opened",
      "dispute.chargeback",
      "dispute.chargeback_reversed",
      "provider.unsupported",
    ]);
    expect(events[0]?.data).toMatchObject({
      captureRef: "cap_1",
      amountMinor: 10000n,
      currency: "CLP",
    });
    expect(events[2]?.data).toMatchObject({
      refundRef: "ref_1",
      amountMinor: 1250n,
      currency: "KWD",
    });
    expect(events[6]?.data).toMatchObject({
      disputeRef: "dsp_1",
      amountMinor: 1000n,
    });
    expect(events[8]?.data).toBeNull();
  });

  test("exposes literal [accepted] acknowledgment for IngressAdapter contract (KD-ACK)", () => {
    const gateway = new AdyenGateway();
    expect(ADYEN_ACKNOWLEDGMENT).toBe("[accepted]");
    expect(gateway.acknowledgment).toBe("[accepted]");
    expect(gateway.provider).toBe("adyen");
  });
});
