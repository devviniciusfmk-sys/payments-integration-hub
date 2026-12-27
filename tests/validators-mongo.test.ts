import { execFileSync } from "node:child_process";
import { MongoDBContainer } from "@testcontainers/mongodb";
import { Binary, Int32, Long, MongoClient, ObjectId } from "mongodb";
import {
  GenericContainer,
  getContainerRuntimeClient,
  getReaper,
} from "testcontainers";
import { expect, test } from "vitest";
import { up } from "../migrations/0001-collections.ts";

const ryuk =
  "testcontainers/ryuk:0.14.0@sha256:7c1a8a9a47c780ed0f983770a662f80deb115d95cce3e2daa3d12115b8cd28f0";

type PortBinding = { HostIp?: string; HostPort?: string };
type ExposedHost = {
  hostConfig: { PortBindings?: Record<string, PortBinding[]> };
};

let portsBoundToLoopback = false;

function bindPublishedPortsToLoopback(): void {
  if (portsBoundToLoopback) {
    return;
  }
  const proto = GenericContainer.prototype as unknown as {
    withExposedPorts: (this: ExposedHost, ...ports: unknown[]) => unknown;
  };
  const original = proto.withExposedPorts;
  proto.withExposedPorts = function exposedOnLoopback(
    this: ExposedHost,
    ...ports: unknown[]
  ) {
    const result = original.call(this, ...ports);
    const bindings = this.hostConfig.PortBindings ?? {};
    for (const entries of Object.values(bindings)) {
      for (const entry of entries) {
        entry.HostIp = "127.0.0.1";
      }
    }
    return result;
  };
  portsBoundToLoopback = true;
}

function publishedHosts(id: string, format: string): string[] {
  const raw = execFileSync("docker", ["inspect", id, "--format", format], {
    encoding: "utf8",
  });
  const parsed = JSON.parse(raw) as Record<string, PortBinding[] | null>;
  return Object.values(parsed)
    .filter((entries): entries is PortBinding[] => Array.isArray(entries))
    .flat()
    .map((entry) => entry.HostIp ?? "");
}

function assertLoopback(id: string): void {
  for (const format of [
    "{{json .HostConfig.PortBindings}}",
    "{{json .NetworkSettings.Ports}}",
  ]) {
    const hosts = publishedHosts(id, format);
    expect(hosts.length).toBeGreaterThan(0);
    for (const host of hosts) {
      expect(host).toBe("127.0.0.1");
    }
  }
}

function containerGone(id: string): boolean {
  try {
    execFileSync("docker", ["inspect", id], { stdio: "ignore" });
    return false;
  } catch {
    return true;
  }
}

async function waitGone(ids: string[]): Promise<void> {
  const deadline = Date.now() + 40_000;
  for (;;) {
    const alive = ids.filter((id) => !containerGone(id));
    if (alive.length === 0) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(`containers still present: ${alive.join(" ")}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

function dockerReady(): boolean {
  try {
    execFileSync("docker", ["info"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function rejected(run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (error) {
    expect((error as { code?: number }).code).toBe(121);
    return;
  }
  throw new Error("invalid document was accepted");
}

test.skipIf(!dockerReady())(
  "mongo accepts one valid document and rejects one invalid document",
  async () => {
    if (process.env.TESTCONTAINERS_RYUK_DISABLED === "true") {
      throw new Error("Ryuk is disabled");
    }
    process.env.TESTCONTAINERS_HOST_OVERRIDE = "127.0.0.1";
    process.env.RYUK_CONTAINER_IMAGE = ryuk;
    process.env.TESTCONTAINERS_RYUK_CONTAINER_IMAGE = ryuk;
    bindPublishedPortsToLoopback();
    const started = await new MongoDBContainer(
      "docker.io/library/mongo:8.2",
    ).start();
    const runtime = await getContainerRuntimeClient();
    const reaper = await getReaper(runtime);
    const ryukId = reaper.containerId;
    const socket = (reaper as { socket?: { destroy: () => void } }).socket;
    let client: MongoClient | undefined;
    try {
      expect(ryukId).not.toBe("");
      expect(socket).toBeDefined();
      assertLoopback(started.getId());
      assertLoopback(ryukId);
      const uri = `${started.getConnectionString()}/hub?replicaSet=rs0&directConnection=true`;
      client = new MongoClient(uri, { serverSelectionTimeoutMS: 20000 });
      await client.connect();
      const db = client.db("hub");
      await up(db);
      type NamedId = { _id: string; [key: string]: unknown };
      const connections = db.collection<NamedId>("connections");
      const endpoints = db.collection<NamedId>("endpoints");
      const tokens = db.collection<NamedId>("change_stream_tokens");
      const now = new Date("2026-12-26T16:00:00.000Z");
      const tenantId = "demo";
      const endpointId = `end_${"a".repeat(16)}`;
      const connectionId = `con_${"b".repeat(16)}`;
      const zero = new Int32(0);
      const money = Long.fromNumber(0);

      await connections.insertOne({
        _id: connectionId,
        tenantId,
        provider: "stripe",
        status: "active",
        signing: {
          secretRef: "STRIPE_FIXTURE_SECRET",
          toleranceSec: new Int32(300),
        },
        createdAt: now,
      });
      await rejected(() =>
        connections.insertOne({
          _id: "bad",
          tenantId,
          provider: "stripe",
          status: "active",
          signing: {
            secretRef: "STRIPE_FIXTURE_SECRET",
            toleranceSec: new Int32(300),
          },
          createdAt: now,
        }),
      );

      const secret = {
        id: "sec1",
        keyVersion: "v1",
        iv: new Binary(Buffer.alloc(12, 1)),
        ciphertext: new Binary(Buffer.alloc(32, 2)),
        tag: new Binary(Buffer.alloc(16, 3)),
        createdAt: now,
        expiresAt: null,
      };
      await endpoints.insertOne({
        _id: endpointId,
        tenantId,
        url: "https://example.test/hook",
        status: "active",
        disabledReason: null,
        secrets: [secret],
        eventTypes: ["payment.authorized"],
        version: new Int32(1),
        createdAt: now,
        updatedAt: now,
      });
      await rejected(() =>
        endpoints.insertOne({
          _id: `end_${"c".repeat(16)}`,
          tenantId,
          url: "https://example.test/hook",
          status: "active",
          disabledReason: null,
          secrets: [{ ...secret, iv: new Binary(Buffer.alloc(16, 1)) }],
          eventTypes: ["payment.authorized"],
          version: new Int32(1),
          createdAt: now,
          updatedAt: now,
        }),
      );

      await db.collection("events").insertOne({
        tenantId,
        connectionId,
        provider: "stripe",
        externalId: "evt_fixture_1",
        type: "payment.authorized",
        providerType: "fixture.authorized",
        typeRank: new Int32(10),
        occurredAt: now,
        receivedAt: now,
        paymentRef: "pay_fixture_1",
        data: { amountMinor: Long.fromNumber(1000), currency: "USD" },
        rawPayloadId: new ObjectId(),
      });
      await rejected(() =>
        db.collection("events").insertOne({
          tenantId,
          connectionId,
          provider: "stripe",
          externalId: "evt_bad",
          type: "payment.authorized",
          providerType: "fixture.authorized",
          typeRank: new Int32(11),
          occurredAt: now,
          receivedAt: now,
          paymentRef: "pay_fixture_1",
          data: { amountMinor: Long.fromNumber(1000), currency: "USD" },
          rawPayloadId: new ObjectId(),
        }),
      );

      await db.collection("raw_payloads").insertOne({
        tenantId,
        eventId: null,
        body: new Binary(Buffer.alloc(8, 4)),
        contentType: "application/json",
        receivedAt: now,
      });
      await rejected(() =>
        db.collection("raw_payloads").insertOne({
          tenantId,
          eventId: null,
          body: new Binary(Buffer.alloc(262145, 4)),
          contentType: "application/json",
          receivedAt: now,
        }),
      );

      await db.collection("payments").insertOne({
        tenantId,
        provider: "stripe",
        paymentRef: "pay_fixture_1",
        state: "authorized",
        currency: "USD",
        currencyConflict: false,
        capturedMinor: money,
        refundAppliedMinor: money,
        refundAwaitingCaptureMinor: money,
        chargebackAppliedMinor: money,
        netMinor: money,
        captures: [],
        refunds: [],
        disputes: [],
        capturesOmitted: zero,
        refundsOmitted: zero,
        disputesOmitted: zero,
        anomalies: [],
        anomaliesOmitted: zero,
        eventCount: zero,
        projectedEventCount: zero,
        projectionVersion: new Int32(1),
        lastEventAt: now,
        stateVersion: zero,
        updatedAt: now,
      });
      await rejected(() =>
        db.collection("payments").insertOne({
          tenantId,
          provider: "stripe",
          paymentRef: "pay_created",
          state: "authorized",
          currency: "USD",
          currencyConflict: false,
          capturedMinor: money,
          refundAppliedMinor: money,
          refundAwaitingCaptureMinor: money,
          chargebackAppliedMinor: money,
          netMinor: money,
          captures: [],
          refunds: [],
          disputes: [],
          capturesOmitted: zero,
          refundsOmitted: zero,
          disputesOmitted: zero,
          anomalies: [],
          anomaliesOmitted: zero,
          eventCount: zero,
          projectedEventCount: zero,
          projectionVersion: new Int32(1),
          lastEventAt: now,
          stateVersion: zero,
          updatedAt: now,
          createdAt: now,
        }),
      );

      const eventId = new ObjectId();
      await db.collection("deliveries").insertOne({
        tenantId,
        eventId,
        endpointId,
        status: "PENDING",
        attemptCount: zero,
        nextAttemptAt: now,
        lockedBy: null,
        lockedUntil: null,
        leaseToken: zero,
        kind: "original",
        replayOf: null,
        lastError: null,
        createdAt: now,
        updatedAt: now,
      });
      await rejected(() =>
        db.collection("deliveries").insertOne({
          tenantId,
          eventId: new ObjectId(),
          endpointId,
          status: "PENDING",
          attemptCount: zero,
          nextAttemptAt: now,
          lockedBy: null,
          lockedUntil: null,
          leaseToken: zero,
          kind: "original",
          replayOf: new ObjectId(),
          lastError: null,
          createdAt: now,
          updatedAt: now,
        }),
      );

      const deliveryId = new ObjectId();
      await db.collection("delivery_attempts").insertOne({
        tenantId,
        deliveryId,
        endpointId,
        attemptNo: new Int32(1),
        startedAt: now,
        finishedAt: now,
        outcome: "success",
        httpStatus: null,
        durationMs: zero,
        responseSnippet: "ok",
      });
      await rejected(() =>
        db.collection("delivery_attempts").insertOne({
          tenantId,
          deliveryId,
          endpointId,
          attemptNo: zero,
          startedAt: now,
          finishedAt: now,
          outcome: "success",
          httpStatus: null,
          durationMs: zero,
          responseSnippet: "ok",
        }),
      );

      await db.collection("discrepancies").insertOne({
        tenantId,
        kind: "amount_mismatch",
        paymentRef: "pay_fixture_1",
        expected: { amountMinor: "1000" },
        found: { amountMinor: "900" },
        detectedAt: now,
        resolvedAt: null,
      });
      await rejected(() =>
        db.collection("discrepancies").insertOne({
          tenantId,
          kind: "not_a_kind",
          paymentRef: "pay_fixture_1",
          expected: {},
          found: {},
          detectedAt: now,
          resolvedAt: null,
        }),
      );

      await db.collection("idempotency_keys").insertOne({
        tenantId,
        key: "a".repeat(16),
        operation: "createEndpoint",
        requestHash: "ab".repeat(32),
        response: { ok: true },
        createdAt: now,
      });
      await rejected(() =>
        db.collection("idempotency_keys").insertOne({
          tenantId,
          key: "short",
          operation: "createEndpoint",
          requestHash: "ab".repeat(32),
          response: { ok: true },
          createdAt: now,
        }),
      );

      await tokens.insertOne({
        _id: "deliveryUpdated",
        resumeToken: { token: "synthetic" },
        updatedAt: now,
      });
      await rejected(() =>
        tokens.insertOne({
          _id: "x".repeat(65),
          resumeToken: { token: "synthetic" },
          updatedAt: now,
        }),
      );
    } finally {
      await client?.close();
      await started.stop();
      socket?.destroy();
      if (socket) {
        await waitGone([started.getId(), ryukId]);
      }
    }
  },
  240_000,
);
