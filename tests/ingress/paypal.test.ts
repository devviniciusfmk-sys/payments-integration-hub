import { randomBytes, X509Certificate } from "node:crypto";
import { describe, expect, test, vi } from "vitest";
import { configurePayPal } from "../../src/ingress/paypal.ts";
import { paypalFixture } from "./paypal-fixture.ts";

const { connection, env, profile, now, signed } = paypalFixture();
const { adapter, secretFor } = configurePayPal([connection], env);
const secret = secretFor(connection);
if (!secret) throw new Error("Missing fixture profile");
const input = {
  ...signed(),
  secret,
  provider: connection.provider,
  receivedAt: now,
  toleranceSec: connection.signing.toleranceSec,
};

describe("local PayPal registration", () => {
  test("requires the local X.509 certificate to be within its validity period", () => {
    const cert = new X509Certificate(profile.certificatePem);
    const clock = vi.spyOn(Date, "now");
    try {
      clock.mockReturnValue(cert.validFromDate.getTime());
      expect(configurePayPal([connection], env).secretFor(connection)).toBe(
        secret,
      );
      for (const time of [
        cert.validFromDate.getTime() - 1,
        cert.validToDate.getTime(),
      ]) {
        clock.mockReturnValue(time);
        expect(() => configurePayPal([connection], env)).toThrow(
          "Invalid local PayPal configuration",
        );
      }
    } finally {
      clock.mockRestore();
    }
  });

  test("expires a previously loaded X.509 binding without a restart", async () => {
    const end = new X509Certificate(
      profile.certificatePem,
    ).validToDate.getTime();
    const clock = vi.spyOn(Date, "now");
    try {
      clock.mockReturnValue(end - 1);
      expect(secretFor(connection)).toBe(secret);
      await adapter.verify({
        ...input,
        ...signed(end - 1 - now.getTime()),
        receivedAt: new Date(end - 1),
      });
      clock.mockReturnValue(end);
      expect(() => secretFor(connection)).toThrow("connection_not_found");
      // A request already holding the profile must still fail at expiry.
      // Sign for that same instant, so the webhook age cannot mask the result.
      await expect(
        adapter.verify({
          ...input,
          ...signed(end - now.getTime()),
          receivedAt: new Date(end),
        }),
      ).rejects.toMatchObject({ status: 401, message: "invalid_signature" });
    } finally {
      clock.mockRestore();
    }
  });

  test("a connection activated after startup requires a freshly loaded profile", () => {
    const startup = configurePayPal(
      [{ ...connection, status: "disabled" }],
      env,
    );
    expect(() => startup.secretFor(connection)).toThrowError(
      expect.objectContaining({ status: 404, message: "connection_not_found" }),
    );
    expect(configurePayPal([connection], env).secretFor(connection)).toBe(
      secret,
    );
  });

  test("inactive rows need no material, invalid active rows stop startup", () => {
    expect(() =>
      configurePayPal([{ ...connection, status: "disabled" }], {}),
    ).not.toThrow();
    expect(() => configurePayPal([connection], {})).toThrow(
      "Invalid local PayPal configuration",
    );
    for (const bad of [
      { webhookId: "" },
      { webhookId: "x|y" },
      { connectionId: "con_paypal0000000002" },
      { tenantId: "demo-b" },
      { certificatePem: "malformed" },
      { certUrl: "https://example.invalid/v1/notifications/certs/CERT-123" },
    ]) {
      const invalid = {
        [connection.signing.secretRef]: JSON.stringify({ ...profile, ...bad }),
      };
      expect(() => configurePayPal([connection], invalid)).toThrow(
        "Invalid local PayPal configuration",
      );
    }
  });

  test("refuses the same webhook ID on two different connections", () => {
    const second = {
      ...connection,
      _id: "con_paypal0000000002",
      signing: { ...connection.signing, secretRef: "PAYPAL_FIXTURE_SECOND" },
    };
    expect(() =>
      configurePayPal([connection, second], {
        ...env,
        PAYPAL_FIXTURE_SECOND: JSON.stringify({
          ...profile,
          connectionId: second._id,
        }),
      }),
    ).toThrow("Invalid local PayPal configuration");
  });

  test("refuses a changed tenant or reference and preserves non-PayPal lookup", () => {
    expect(() => secretFor({ ...connection, tenantId: "demo-b" })).toThrow(
      "connection_not_found",
    );
    expect(() =>
      secretFor({
        ...connection,
        signing: { ...connection.signing, secretRef: "PAYPAL_FIXTURE_OTHER" },
      }),
    ).toThrow("connection_not_found");
    expect(secretFor({ ...connection, provider: "stripe" })).toBeUndefined();
    const synthetic = randomBytes(32).toString("hex");
    const lookup = configurePayPal([], {
      STRIPE_FIXTURE_SECRET: synthetic,
    }).secretFor;
    expect(
      lookup({
        ...connection,
        provider: "stripe",
        signing: { ...connection.signing, secretRef: "STRIPE_FIXTURE_SECRET" },
      }),
    ).toBe(synthetic);
  });
});

describe("PayPal raw ingress", () => {
  test("verifies original bytes and normalizes a synthetic capture", async () => {
    await adapter.verify(input);
    expect(adapter.normalize(input)).toMatchObject([
      {
        provider: "paypal",
        externalId: "WH-FIXTURE-001",
        paymentRef: "ORD-001",
        type: "payment.captured",
        data: { amountMinor: 1234n, currency: "BRL" },
      },
    ]);
    const compact = Buffer.from(
      JSON.stringify(JSON.parse(input.body.toString())),
    );
    await expect(
      adapter.verify({ ...input, body: compact }),
    ).rejects.toMatchObject({ status: 401 });
  });

  test("rejects a different webhook, missing headers and any unpinned URL", async () => {
    await expect(
      adapter.verify({ ...input, ...signed(0, "WH-WRONG") }),
    ).rejects.toMatchObject({ status: 401 });
    for (const change of [
      { "paypal-transmission-sig": "" },
      { "paypal-transmission-id": ["one", "two"] },
      { "paypal-auth-algo": "invalid" },
      { "paypal-cert-url": profile.certUrl + "-other" },
      { "paypal-cert-url": "https://example.invalid/untrusted" },
    ]) {
      await expect(
        adapter.verify({ ...input, headers: { ...input.headers, ...change } }),
      ).rejects.toMatchObject({ status: 401, message: "invalid_signature" });
    }
  });

  test("enforces the connection window in both directions", async () => {
    for (const direction of [-1, 1]) {
      await adapter.verify({ ...input, ...signed(direction * 300000) });
      await expect(
        adapter.verify({ ...input, ...signed(direction * 300001) }),
      ).rejects.toMatchObject({
        status: 401,
        message: "timestamp_out_of_tolerance",
      });
    }
  });
});
