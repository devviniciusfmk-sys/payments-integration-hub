import { createHmac, randomBytes } from "node:crypto";
import Fastify, { LogController } from "fastify";
import { type Db, ObjectId } from "mongodb";
import { Webhook } from "standardwebhooks";
import { expect, test, vi } from "vitest";
import { ensureFixtureTarget, fixtureDocuments } from "../scripts/seed-abe.ts";
import { webhookRoutes } from "../src/ingress/http.ts";
import type { InternalSpan, Stage } from "../src/telemetry.ts";
import {
  createStageSource,
  traceDigest,
  validCarrier,
} from "../src/telemetry.ts";
import { prepareSourceExport } from "../src/telemetry-export.ts";
import { httpReply } from "../src/worker/policy.ts";
import { workOnce } from "../src/worker/process.ts";
import { claim, finish } from "../src/worker/queue.ts";
import { signedHeaders } from "../src/worker/secrets.ts";
import { send } from "../src/worker/transport.ts";
import { receiver, shortHash } from "./fixtures/e10-receiver.ts";
import { signedStripePair } from "./fixtures/e10-stripe.ts";

vi.mock("../src/worker/queue.ts", () => ({
  claim: vi.fn(),
  finish: vi.fn(),
  circuitUntil: async () => null,
}));
vi.mock("../src/worker/transport.ts", () => ({ send: vi.fn() }));
const keys = {
  encryptionKeys: { v1: randomBytes(32) },
  encryptionActiveKey: "v1",
};
const cfg = {
  ...keys,
  leaseMs: 30000,
  maxAttempts: 8,
  backoffBaseMs: 100,
  backoffMaxMs: 3000,
  deliveryTimeoutMs: 10000,
  allowPrivateDestinations: true,
};
const env = {
  FAKE_RECEIVER_SECRET: `whsec_${randomBytes(32).toString("base64")}`,
  STRIPE_FIXTURE_SECRET: randomBytes(32).toString("hex"),
};
const target = {
  CHAOS_ENABLED: "1",
  NODE_ENV: "test",
  COMPOSE_PROJECT_NAME: "hubchaos-fixture",
  MONGODB_URI: "mongodb://mongo:27017/?replicaSet=rs0",
  MONGODB_DB: "hub_chaos",
};
const parent = `00-${"a".repeat(32)}-${"b".repeat(16)}-01`;
const child = parent.replace("b".repeat(16), "c".repeat(16));

test("seed requires the disposable database and canonical receiver key", () => {
  expect(() => ensureFixtureTarget(target)).not.toThrow();
  for (const [key, value] of Object.entries(target))
    expect(() =>
      ensureFixtureTarget({ ...target, [key]: `${value}x!` }),
    ).toThrow();
  for (const bad of ["", "invalid", randomBytes(8).toString("base64")])
    expect(() =>
      fixtureDocuments(keys, { ...env, FAKE_RECEIVER_SECRET: bad }),
    ).toThrow();
});
test("fixture writes only a reference and encrypted receiver key, compatible with the receiver", () => {
  const { connection, endpoint } = fixtureDocuments(keys, env);
  expect(JSON.stringify({ connection, endpoint })).not.toContain(
    env.STRIPE_FIXTURE_SECRET,
  );
  expect(JSON.stringify(endpoint)).not.toContain(
    env.FAKE_RECEIVER_SECRET.slice(6),
  );
  expect(connection.signing.secretRef).toBe("STRIPE_FIXTURE_SECRET");
  const headers = signedHeaders(
    keys,
    { ...endpoint, status: "active" },
    "msg_fixture",
    "{}",
    new Date(),
  );
  expect(() =>
    new Webhook(env.FAKE_RECEIVER_SECRET).verify("{}", headers),
  ).not.toThrow();
});
test("only a valid generated carrier crosses the boundary", () => {
  expect(validCarrier(parent)).toBe(true);
  for (const bad of [
    undefined,
    "",
    parent.replaceAll("a", "0"),
    parent.replaceAll("b", "0"),
    `${parent}\n`,
    `${parent}extra`,
  ])
    expect(validCarrier(bad)).toBe(false);
});
test("worker reads the event parent for the tenant, sends a child carrier and records the outcome", async () => {
  const { endpoint } = fixtureDocuments(keys, env);
  const eventId = new ObjectId();
  const job = {
    _id: new ObjectId(),
    tenantId: endpoint.tenantId,
    endpointId: endpoint._id,
    eventId,
    lockedBy: "fixture",
    leaseToken: 1,
    attemptCount: 0,
  };
  vi.mocked(claim).mockResolvedValue(job);
  vi.mocked(finish).mockResolvedValue(true);
  vi.mocked(send).mockResolvedValue({ outcome: "success", httpStatus: 200 });
  const findTrace = vi.fn().mockResolvedValue({ traceparent: parent });
  const db = {
    collection: (name: string) => ({
      findOne:
        name === "event_traces"
          ? findTrace
          : async () => (name === "events" ? { data: null } : endpoint),
    }),
  } as unknown as Db;
  const end = vi.fn();
  const telemetry = { start: vi.fn(() => ({ traceparent: child, end })) };
  const observeClaim = vi.fn();
  expect(await workOnce(db, "fixture", cfg, observeClaim, telemetry)).toBe(
    "completed",
  );
  expect(observeClaim).toHaveBeenCalledTimes(1);
  expect(observeClaim.mock.calls[0][0]).toBeGreaterThanOrEqual(0);
  expect(findTrace.mock.calls[0][0]).toEqual({
    _id: eventId,
    tenantId: job.tenantId,
  });
  expect(telemetry.start).toHaveBeenCalledWith("delivery", parent, 1);
  expect(vi.mocked(send).mock.calls[0][1].traceparent).toBe(child);
  expect(end).toHaveBeenCalledWith("success");
  for (const fault of ["read", "start", "end"]) {
    const fail = () => {
      throw new Error("diagnostic unavailable");
    };
    if (fault === "read") findTrace.mockRejectedValueOnce(new Error("read"));
    if (fault === "start") telemetry.start.mockImplementationOnce(fail);
    if (fault === "end") end.mockImplementationOnce(fail);
    const before = vi.mocked(send).mock.calls.length;
    expect(await workOnce(db, "fixture", cfg, telemetry)).toBe("completed");
    expect(send).toHaveBeenCalledTimes(before + 1);
    expect(finish).toHaveBeenCalledTimes(before + 1);
  }
  // A clock rollback invalidates the measurement after a successful delivery.
  const sink = { span: vi.fn(), add: vi.fn() };
  const measured = prepareSourceExport(sink);
  const clock = vi.spyOn(Date, "now").mockReturnValue(2000);
  vi.mocked(send).mockImplementationOnce(async () => {
    clock.mockReturnValue(1999);
    return { outcome: "success", httpStatus: 200 };
  });
  const priorSends = vi.mocked(send).mock.calls.length;
  const priorFinishes = vi.mocked(finish).mock.calls.length;
  try {
    expect(await workOnce(db, "fixture", cfg, measured.telemetry)).toBe(
      "completed",
    );
  } finally {
    clock.mockRestore();
  }
  expect(send).toHaveBeenCalledTimes(priorSends + 1);
  expect(finish).toHaveBeenCalledTimes(priorFinishes + 1);
  expect(sink.span).not.toHaveBeenCalled();
  expect(sink.add).not.toHaveBeenCalled();
  expect(await measured.sourceComplete()).toBe(false);
  expect(measured.measurementValid()).toBe(false);
  for (const url of [
    "https://example.invalid/webhook",
    "http://fake-receiver:8080/other",
  ]) {
    endpoint.url = url;
    await workOnce(db, "fixture", cfg, telemetry);
    expect(vi.mocked(send).mock.lastCall?.[1]).not.toHaveProperty(
      "traceparent",
    );
  }
});

test.each(["none", "start", "end", "storage"])(
  "signed webhook commits with telemetry fault %s",
  async (fault) => {
    const { connection, endpoint } = fixtureDocuments(keys, env);
    const raw = JSON.stringify({
      id: "evt_fixture01",
      type: "charge.captured",
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          id: "ch_fixture",
          payment_intent: "pi_fixture",
          amount_captured: 123,
          currency: "usd",
        },
      },
    });
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = createHmac("sha256", env.STRIPE_FIXTURE_SECRET)
      .update(`${timestamp}.${raw}`)
      .digest("hex");
    const session = {
      startTransaction: vi.fn(),
      commitTransaction: vi.fn(),
      inTransaction: () => true,
      abortTransaction: vi.fn(),
      endSession: vi.fn(),
    };
    const eventInsert = vi.fn();
    const traceInsert = vi.fn();
    const deliveryInsert = vi.fn();
    const tables: Record<string, unknown> = {
      connections: { findOne: async () => connection },
      events: { insertOne: eventInsert },
      raw_payloads: { insertOne: vi.fn() },
      endpoints: { find: () => ({ toArray: async () => [endpoint] }) },
      deliveries: { insertMany: deliveryInsert },
      event_traces: { insertOne: traceInsert },
    };
    const db = {
      client: { startSession: () => session },
      collection: (name: string) => tables[name],
    } as unknown as Db;
    const end = vi.fn();
    const telemetry = {
      start: vi.fn((stage: Stage) => ({
        traceparent: stage === "webhook" ? parent : child,
        end,
      })),
    };
    const fail = () => {
      throw new Error("diagnostic unavailable");
    };
    if (fault === "start") telemetry.start.mockImplementationOnce(fail);
    if (fault === "end") end.mockImplementationOnce(fail);
    if (fault === "storage")
      traceInsert.mockRejectedValueOnce(new Error("write"));
    const app = Fastify();
    try {
      await app.register(webhookRoutes, {
        db,
        maxBodyBytes: 32768,
        secretFor: () => env.STRIPE_FIXTURE_SECRET,
        telemetry,
      });
      const response = await app.inject({
        method: "POST",
        url: `/webhooks/${connection._id}`,
        payload: raw,
        headers: {
          "content-type": "application/json",
          "stripe-signature": `t=${timestamp},v1=${signature}`,
          traceparent: "untrusted",
        },
      });
      expect(response.statusCode).toBe(200);
      expect(deliveryInsert).toHaveBeenCalledTimes(1);
      if (fault === "start") {
        expect(traceInsert).not.toHaveBeenCalled();
        return;
      }
      if (fault === "storage") {
        expect(traceInsert).toHaveBeenCalledTimes(1);
        expect(eventInsert).toHaveBeenCalledTimes(2);
        expect(deliveryInsert.mock.calls[0][0][0].eventId).toEqual(
          eventInsert.mock.calls[1][0]._id,
        );
        return;
      }
      expect(telemetry.start.mock.calls).toEqual([
        ["webhook", undefined, undefined, expect.any(Number)],
        ["event", parent],
      ]);
      const id = eventInsert.mock.calls[0][0]._id;
      expect(traceInsert).toHaveBeenCalledWith(
        { _id: id, tenantId: connection.tenantId, traceparent: child },
        { session },
      );
      expect(deliveryInsert.mock.calls[0][0][0].eventId).toEqual(id);
      expect(end.mock.calls).toEqual([["ok"], ["ok"]]);
    } finally {
      await app.close();
    }
  },
);

test("E10 M1 and M2 correlate separate events, count 200 and 429/200, and expose only sanitized evidence", async () => {
  const { connection, endpoint } = fixtureDocuments(keys, env);
  const canary = randomBytes(24).toString("hex");
  const apiSpans: InternalSpan[] = [];
  const workerSpans: InternalSpan[] = [];
  const api = createStageSource((s) => apiSpans.push(s));
  const worker = createStageSource((s) => workerSpans.push(s));
  const session = {
    startTransaction: vi.fn(),
    commitTransaction: vi.fn(),
    inTransaction: () => true,
    abortTransaction: vi.fn(),
    endSession: vi.fn(),
  };
  const eventInsert = vi.fn();
  const deliveryInsert = vi.fn();
  const received = receiver(env.FAKE_RECEIVER_SECRET, true, false);
  const receipts: Array<ReturnType<typeof received>> = [];
  const carriers = new Map<string, string>();
  const db = {
    client: { startSession: () => session },
    collection: (name: string) => {
      switch (name) {
        case "connections":
          return { findOne: async () => connection };
        case "endpoints":
          return {
            find: () => ({ toArray: async () => [endpoint] }),
            findOne: async () => endpoint,
          };
        case "events":
          return {
            insertOne: eventInsert,
            findOne: async (query: { _id: ObjectId }) =>
              eventInsert.mock.calls.find(([row]) =>
                row._id.equals(query._id),
              )?.[0],
          };
        case "deliveries":
          return { insertMany: deliveryInsert };
        case "event_traces":
          return {
            insertOne: async (row: { _id: ObjectId; traceparent: string }) =>
              carriers.set(row._id.toHexString(), row.traceparent),
            findOne: async (query: { _id: ObjectId }) => ({
              traceparent: carriers.get(query._id.toHexString()),
            }),
          };
        case "raw_payloads":
          return { insertOne: vi.fn() };
        default:
          throw new Error("unexpected collection");
      }
    },
  } as unknown as Db;
  const logs: string[] = [];
  const app = Fastify({
    logger: {
      stream: {
        write: (chunk: string) => {
          logs.push(chunk);
        },
      },
    },
    logController: new LogController({ disableRequestLogging: true }),
  });
  const summaries = [];
  try {
    await app.register(webhookRoutes, {
      db,
      maxBodyBytes: 32768,
      secretFor: () => env.STRIPE_FIXTURE_SECRET,
      telemetry: api.telemetry,
    });
    const baseline = [api.metrics(), worker.metrics()];
    expect(baseline.map((m) => m.points)).toEqual([[], []]);
    const pair = signedStripePair(env.STRIPE_FIXTURE_SECRET, canary);
    for (const [scenario, statuses] of [[200], [429, 200]].entries()) {
      const { body, headers } = pair[scenario];
      const response = await app.inject({
        method: "POST",
        url: `/webhooks/${connection._id}`,
        payload: body,
        headers: { ...headers, traceparent: parent },
      });
      expect(response.statusCode).toBe(200);
      const eventId = eventInsert.mock.lastCall?.[0]._id;
      const ingress = apiSpans.findLast((s) => s.name === "ingress");
      const persist = apiSpans.findLast((s) => s.name === "persist");
      if (!ingress || !persist) throw new Error("missing spans");
      expect(
        persist.traceId === ingress.traceId &&
          persist.parentSpanId === ingress.spanId,
      ).toBe(true);
      expect(
        carriers.get(eventId.toHexString())?.slice(36, 52) === persist.spanId,
      ).toBe(true);
      expect(deliveryInsert.mock.lastCall?.[0][0].eventId).toEqual(eventId);
      const deliveryId = new ObjectId();
      for (const [index, status] of statuses.entries()) {
        vi.mocked(claim).mockResolvedValueOnce({
          _id: deliveryId,
          tenantId: connection.tenantId,
          endpointId: endpoint._id,
          eventId,
          lockedBy: "fixture",
          leaseToken: index + 1,
          attemptCount: index,
        });
        vi.mocked(finish).mockResolvedValueOnce(true);
        vi.mocked(send).mockImplementationOnce(async (url, headers, body) => {
          if (url !== "http://fake-receiver:8080/webhook")
            throw new Error("Unexpected receiver");
          const receipt = received(headers, Buffer.from(body));
          receipts.push(receipt);
          return httpReply(receipt.status);
        });
        expect(await workOnce(db, "fixture", cfg, worker.telemetry)).toBe(
          "completed",
        );
        const span = workerSpans.at(-1);
        const receipt = receipts.at(-1);
        expect(receipt).toEqual({
          attempt: index + 1,
          status,
          signatureValid: true,
          deliveryHash: shortHash("msg_" + deliveryId.toHexString()),
          contextHash: shortHash(`00-${span?.traceId}-${span?.spanId}-01`),
        });
        const outbound = vi.mocked(send).mock.lastCall?.[1].traceparent;
        expect(
          span?.traceId === ingress.traceId &&
            span?.parentSpanId === persist.spanId,
        ).toBe(true);
        expect(outbound === `00-${span?.traceId}-${span?.spanId}-01`).toBe(
          true,
        );
        expect(span?.attributes).toEqual({
          "hub.stage": "delivery",
          "hub.delivery_attempt": index + 1,
        });
        expect(span?.status).toBe(status === 200 ? "OK" : "ERROR");
      }
      const spans = [...apiSpans, ...workerSpans].filter(
        (s) => s.traceId === ingress.traceId,
      );
      const counts = ["ingress", "persist", "delivery"].map(
        (n) => spans.filter((s) => s.name === n).length,
      );
      expect(counts).toEqual([1, 1, statuses.length]);
      expect(ingress.traceId === parent.slice(3, 35)).toBe(false);
      summaries.push({
        scenario: scenario + 1,
        hash: traceDigest(ingress.traceId),
        counts,
      });
    }
    expect(summaries[0].hash === summaries[1].hash).toBe(false);
    const metrics = [api.metrics(), worker.metrics()];
    expect(
      metrics.map((m, i) => m.startTimeMs === baseline[i].startTimeMs),
    ).toEqual([true, true]);
    const counts = {
      ...api.delta(baseline[0], metrics[0]),
      ...worker.delta(baseline[1], metrics[1]),
    };
    expect(counts).toEqual({
      "ingress/ok": 2,
      "persist/ok": 2,
      "delivery/success": 2,
      "delivery/http_error": 1,
    });
    expect(metrics).toEqual([api.metrics(), worker.metrics()]);
    for (const m of metrics)
      expect(m).toMatchObject({
        name: "hub.operations",
        unit: "1",
        temporality: "cumulative",
        monotonic: true,
      });
    expect(receipts.map((r) => r.status)).toEqual([200, 429, 200]);
    expect(apiSpans.length + workerSpans.length).toBe(7);
    expect(workerSpans.filter((s) => s.status === "ERROR")).toHaveLength(1);
    const summary = JSON.stringify({ summaries, counts, receipts });
    const internal = JSON.stringify([
      ...apiSpans,
      ...workerSpans,
      ...metrics,
      ...logs,
    ]);
    expect(internal.includes(canary) || summary.includes(canary)).toBe(false);
    for (const span of [...apiSpans, ...workerSpans]) {
      expect(span.endTimeMs >= span.startTimeMs).toBe(true);
      expect(
        summary.includes(span.traceId) || summary.includes(span.spanId),
      ).toBe(false);
      expect(Object.keys(span.attributes).sort()).toEqual(
        span.name === "delivery"
          ? ["hub.delivery_attempt", "hub.stage"]
          : ["hub.stage"],
      );
    }
    console.info(summary);
  } finally {
    await app.close();
  }
});

test("counter delta uses one emitter lifetime; a restarted emitter invalidates the run", () => {
  const source = createStageSource(() => {});
  const first = source.telemetry.start("webhook");
  first.end("ok");
  first.end("ok");
  const baseline = source.metrics();
  source.telemetry.start("webhook").end("ok");
  const final = source.metrics();
  expect(source.delta(baseline, final)).toEqual({ "ingress/ok": 1 });
  expect(source.delta(final, final)).toEqual({ "ingress/ok": 0 });
  expect(() => source.delta(final, baseline)).toThrow("Counter decreased");
  const restart = createStageSource(() => {});
  expect(() => restart.delta(baseline, restart.metrics())).toThrow(
    "Emitter changed",
  );
});
