import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import Fastify from "fastify";
import type { Db, Document } from "mongodb";
import { Webhook } from "standardwebhooks";
import { webhookRoutes } from "../../src/ingress/http.ts";
import type { Connection } from "../../src/ingress/store.ts";
import { type Endpoint, encryptSecret } from "../../src/worker/secrets.ts";

export const benchScope = {
  tenantId: "demo-bench",
  provider: "stripe",
} as const;
export const connectionId = "con_0000000000000001";
export const endpointCount = 2;

export function paymentRef(index: number) {
  return `pi_${String(index).padStart(8, "0")}`;
}

export async function withWebhookFixture<T>(
  db: Db,
  run: (fixture: {
    post: (index: number) => Promise<{ status: string; latencyMs: number }>;
    deliveries: ReadonlySet<string>;
    workerConfig: {
      leaseMs: number;
      maxAttempts: number;
      backoffBaseMs: number;
      backoffMaxMs: number;
      allowPrivateDestinations: boolean;
      deliveryTimeoutMs: number;
      encryptionActiveKey: string;
      encryptionKeys: Record<string, Buffer>;
    };
  }) => Promise<T>,
) {
  const ingressSecret = randomBytes(32).toString("hex");
  const signingSecret = randomBytes(32);
  const verifier = new Webhook(`whsec_${signingSecret.toString("base64")}`);
  const workerConfig = {
    leaseMs: 30000,
    maxAttempts: 1,
    backoffBaseMs: 1000,
    backoffMaxMs: 1000,
    allowPrivateDestinations: true,
    deliveryTimeoutMs: 10000,
    encryptionActiveKey: "v1",
    encryptionKeys: { v1: randomBytes(32) },
  };
  const deliveries = new Set<string>();
  const erp = createServer(async (request, response) => {
    try {
      let body = "";
      for await (const chunk of request.setEncoding("utf8")) body += chunk;
      assert.equal(request.method, "POST");
      const webhookId = request.headers["webhook-id"];
      assert(typeof webhookId === "string" && !deliveries.has(webhookId));
      const event = verifier.verify(
        body,
        request.headers as Record<string, string>,
      ) as {
        type: string;
        data: { amountMinor: string };
      };
      assert.equal(event.type, "payment.captured");
      assert.equal(event.data.amountMinor, "120");
      deliveries.add(webhookId);
      response.writeHead(204).end();
    } catch {
      response.writeHead(400).end();
    }
  });
  const app = Fastify();
  try {
    const loopback = await lookup("localhost", { all: true });
    assert(
      loopback.length &&
        loopback.every(
          ({ address }) => address === "127.0.0.1" || address === "::1",
        ),
    );
    erp.listen(0, "localhost");
    await once(erp, "listening");
    const { port } = erp.address() as AddressInfo;
    const now = new Date();
    await db.collection<Connection & Document>("connections").insertOne({
      _id: connectionId,
      ...benchScope,
      status: "active",
      createdAt: now,
      signing: { secretRef: "STRIPE_FIXTURE_SECRET", toleranceSec: 300 },
    });
    for (let i = 0; i < endpointCount; i++) {
      const _id = `end_${String(i).padStart(16, "0")}`;
      await db.collection<Endpoint & Document>("endpoints").insertOne({
        _id,
        tenantId: benchScope.tenantId,
        url: `http://localhost:${port}/erp`,
        eventTypes: ["payment.captured"],
        status: "active",
        version: 1,
        disabledReason: null,
        secrets: [
          encryptSecret(
            workerConfig,
            benchScope.tenantId,
            _id,
            "active",
            signingSecret,
          ),
        ],
        createdAt: now,
        updatedAt: now,
      });
    }
    await app.register(webhookRoutes, {
      db,
      maxBodyBytes: 262144,
      secretFor: () => ingressSecret,
    });
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const stamp = Math.floor(Date.now() / 1000);
    async function post(index: number) {
      const id = String(index).padStart(8, "0");
      const body = JSON.stringify({
        id: `evt_${id}`,
        type: "charge.captured",
        created: stamp,
        data: {
          object: {
            id: `ch_${id}`,
            payment_intent: paymentRef(index),
            amount_captured: 120,
            currency: "usd",
          },
        },
      });
      const digest = createHmac("sha256", ingressSecret)
        .update(`${stamp}.${body}`)
        .digest("hex");
      const started = performance.now();
      const response = await fetch(`${address}/webhooks/${connectionId}`, {
        method: "POST",
        redirect: "error",
        body,
        signal: AbortSignal.timeout(30000),
        headers: {
          "content-type": "application/json",
          "stripe-signature": `t=${stamp},v1=${digest}`,
        },
      });
      const receipt = (await response.json()) as { status: string };
      assert.equal(
        response.status,
        200,
        "Local webhook request did not return 200",
      );
      return { status: receipt.status, latencyMs: performance.now() - started };
    }
    return await run({ post, deliveries, workerConfig });
  } finally {
    try {
      await app.close();
    } finally {
      if (erp.listening)
        await new Promise<void>((resolve, reject) => {
          erp.close((error) => (error ? reject(error) : resolve()));
        });
    }
  }
}
