import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { Webhook } from "standardwebhooks";
import { afterEach, expect, test } from "vitest";
import { createFakeGateway } from "../../src/simulators/gateway.ts";
import { createReceiver } from "../../src/simulators/receiver.ts";

const secret = `whsec_${randomBytes(32).toString("base64")}`;
const id = `msg_${"a".repeat(24)}`;
const servers: ReturnType<typeof createReceiver>["server"][] = [];
afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          ),
      ),
  );
});
test("fake gateway returns isolated snapshots", () => {
  const gateway = createFakeGateway([
    {
      paymentRef: "pay_1",
      amountMinor: 1200,
      currency: "BRL",
      status: "captured",
      provider: "stripe",
      tenantId: "tenant_fixture",
      connectionId: "connection_fixture",
      occurredAt: "2026-01-01T00:00:00.000Z",
    },
  ]);
  const window = {
    connectionId: "connection_fixture",
    from: "2025-01-01T00:00:00Z",
    to: "2027-01-01T00:00:00Z",
  };
  const first = gateway.list(window)[0];
  if (!first) throw new Error("missing fixture");
  first.amountMinor = 0;
  expect(gateway.list(window)[0]?.amountMinor).toBe(1200);
});
test("receiver records repeated IDs and deterministic failures", async () => {
  const receiver = createReceiver(secret, [{ status: 500 }, { status: 200 }]);
  servers.push(receiver.server);
  receiver.server.listen(0, "127.0.0.1");
  await once(receiver.server, "listening");
  const address = receiver.server.address();
  if (!address || typeof address === "string")
    throw new Error("missing address");
  const url = `http://127.0.0.1:${address.port}/webhook`;
  const send = () => {
    const now = new Date();
    return fetch(url, {
      method: "POST",
      headers: {
        "webhook-id": id,
        "webhook-timestamp": String(Math.floor(now.getTime() / 1000)),
        "webhook-signature": new Webhook(secret).sign(id, now, "{}"),
      },
      body: "{}",
    });
  };
  expect((await send()).status).toBe(500);
  expect((await send()).status).toBe(200);
  expect(receiver.received.map((item) => item.id)).toEqual([id, id]);
  expect(receiver.received.every((item) => item.signatureValid)).toBe(true);
});

test("simulated event correlates trace stages and counts without body or secrets", async () => {
  const { simulateDelivery } = await import("../../src/simulators/flow.ts");
  const { createTelemetry } = await import("../../src/simulators/telemetry.ts");
  const receiver = createReceiver(secret);
  servers.push(receiver.server);
  receiver.server.listen(0, "127.0.0.1");
  await once(receiver.server, "listening");
  const address = receiver.server.address();
  if (!address || typeof address === "string")
    throw new Error("missing address");
  const telemetry = createTelemetry();
  expect(
    await simulateDelivery(
      "a".repeat(24),
      "c".repeat(24),
      `http://127.0.0.1:${address.port}/webhook`,
      telemetry,
      secret,
    ),
  ).toBe(200);
  const result = telemetry.snapshot();
  expect(result.records.map((record) => record.stage)).toEqual([
    "webhook",
    "event",
    "delivery",
  ]);
  expect(new Set(result.records.map((record) => record.traceId)).size).toBe(1);
  expect(result.counts).toEqual({ webhook: 1, event: 1, delivery: 1 });
  expect(receiver.received.map((item) => item.id)).toEqual([
    `msg_${"c".repeat(24)}`,
  ]);
  expect(receiver.received[0]?.traceId).toBe(result.records[0]?.traceId);
  expect(JSON.stringify(result)).not.toMatch(
    /authorization|secret|payload|signature/i,
  );
  await expect(
    simulateDelivery(
      "b".repeat(24),
      "c".repeat(24),
      "http://example.com/",
      telemetry,
      secret,
    ),
  ).rejects.toThrow();
});
