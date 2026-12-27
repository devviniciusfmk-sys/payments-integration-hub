import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Connection } from "../../src/ingress/store.ts";
import {
  generateSyntheticPayPalKeyPair,
  signPayPalFixture,
} from "../../src/providers/paypal/fixtures.ts";

function selfSignedCertificate(privateKey: string) {
  const dir = mkdtempSync(join(tmpdir(), "paypal-fixture-"));
  const path = join(dir, "ephemeral.pem");
  try {
    writeFileSync(path, privateKey, { mode: 0o600 });
    return execFileSync(
      "openssl",
      [
        "req",
        "-new",
        "-x509",
        "-key",
        path,
        "-days",
        "1",
        "-subj",
        "/CN=PayPal-local-fixture",
      ],
      { encoding: "utf8" },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function paypalFixture() {
  const keys = generateSyntheticPayPalKeyPair();
  const connection: Connection = {
    _id: "con_paypal0000000001",
    tenantId: "demo-a",
    provider: "paypal",
    status: "active",
    signing: { secretRef: "PAYPAL_FIXTURE_DEMO", toleranceSec: 300 },
  };
  const profile = {
    tenantId: connection.tenantId,
    connectionId: connection._id,
    webhookId: keys.webhookId,
    certUrl: keys.certUrl,
    certificatePem: selfSignedCertificate(keys.privateKeyPem),
  };
  const env = { [connection.signing.secretRef]: JSON.stringify(profile) };
  const now = new Date();
  const event = {
    id: "WH-FIXTURE-001",
    create_time: now.toISOString(),
    event_type: "PAYMENT.CAPTURE.COMPLETED",
    resource: {
      id: "CAP-001",
      amount: { currency_code: "BRL", value: "12.34" },
      supplementary_data: { related_ids: { order_id: "ORD-001" } },
    },
  };
  function signed(offsetMs = 0, webhookId = keys.webhookId) {
    const { rawBody, headers } = signPayPalFixture({
      event,
      keys: { ...keys, webhookId },
      transmissionTime: new Date(now.getTime() + offsetMs).toISOString(),
      rawBodyOverride: JSON.stringify(event, null, 2) + "\n",
    });
    return {
      body: Buffer.from(rawBody),
      headers: {
        "content-type": "application/json",
        "paypal-transmission-id": headers.transmissionId,
        "paypal-transmission-time": headers.transmissionTime,
        "paypal-transmission-sig": headers.transmissionSig,
        "paypal-cert-url": headers.certUrl,
        "paypal-auth-algo": headers.authAlgo,
      },
    };
  }
  return { connection, env, profile, now, signed };
}
