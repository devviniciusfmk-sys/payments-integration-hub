// Preload only in the child that runs the application entry point. No socket is opened.

import { createHmac, randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import Fastify, { type FastifyInstance } from "fastify";
import type { Db } from "mongodb";
import { fixtureDocuments } from "../../scripts/seed-abe.ts";

export { LogController } from "fastify";

import { createStageSource } from "../../src/telemetry.ts";

const secret = randomBytes(32).toString("hex");
const { connection } = fixtureDocuments(
  { encryptionKeys: { v1: randomBytes(32) }, encryptionActiveKey: "v1" },
  {
    FAKE_RECEIVER_SECRET: "whsec_" + randomBytes(32).toString("base64"),
    STRIPE_FIXTURE_SECRET: secret,
  },
);
const scenario = process.env.SHUTDOWN_CASE;
process.env.STRIPE_FIXTURE_SECRET = secret;
const slotCase = scenario?.startsWith("slot-");
let claims = 0;
const release = Promise.withResolvers<void>();

const source = createStageSource((span) => console.log(span.name));
const tables: Record<string, unknown> = {
  connections: {
    findOne: async () => {
      if (scenario === "hang") {
        process.kill(process.pid, "SIGTERM");
        // Keep a live handle like an outstanding database operation.
        await sleep(90_000);
      }
      return connection;
    },
    find: () => ({ toArray: async () => [] }),
  },
  events: {
    insertOne: async () => {
      process.kill(process.pid, "SIGTERM");
      await release.promise;
    },
  },
  event_traces: { insertOne: async () => {} },
  raw_payloads: { insertOne: async () => {} },
  endpoints: { find: () => ({ toArray: async () => [] }) },
};
const db = {
  collection: (name: string) => tables[name],
  client: {
    startSession: () => ({
      startTransaction() {},
      commitTransaction() {},
      endSession() {},
      inTransaction: () => false,
    }),
  },
} as unknown as Db;
export function loadConfig() {
  return {
    workerConcurrency: slotCase ? 2 : 1,
    workerEndpointConcurrency: 1,
    telemetryEnabled: true,
    logLevel: "silent",
    maxBodyBytes: 32768,
    port: 3000,
  };
}
export function readGraphqlCursorKey() {
  return Buffer.alloc(32);
}
export function createMongoClient() {
  return {
    connect: async () => {
      if (scenario === "boot") {
        process.kill(process.pid, "SIGTERM");
        await sleep(30);
      }
    },
    db: () => db,
    close: async () => {
      console.log("mongo-close");
      if (
        scenario === "close-failed" ||
        scenario === "finalize-and-close-failed"
      )
        throw new Error("synthetic-private-driver-detail");
    },
  };
}
export function workerMigrationsReady() {
  return true;
}
export function createMongoPaymentProjector() {
  return undefined;
}
// The fixture clock advances only after delivery completion microtasks settle.
export async function setTimeout(
  ms: number,
  value?: undefined,
  options?: { signal?: AbortSignal },
) {
  if (ms !== 250) throw new Error("unexpected poll interval");
  if (scenario === "slot-after") release.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
  if (options?.signal?.aborted) return;
  console.log("poll-expired");
  return value;
}
export async function claim(
  _db: Db,
  _worker: string,
  _leaseMs: number,
  saturated: string[],
) {
  if (slotCase) {
    claims++;
    console.log("claim-" + claims + ":" + saturated.join(","));
    if (claims === 1 && scenario !== "slot-idle") return { endpointId: "busy" };
    if (claims === 2 && scenario === "slot-during") {
      release.resolve();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (claims === (scenario === "slot-idle" ? 2 : 3)) process.emit("SIGTERM");
    return null;
  }
  return { endpointId: "shutdown-fixture" };
}
export async function processClaim() {
  if (slotCase) {
    await release.promise;
    return "delivered";
  }
  console.log("delivery-start");
  console.log("draining");
  const interrupted = new Promise<void>((resolve) =>
    process.once("SIGTERM", resolve),
  );
  process.kill(process.pid, "SIGTERM");
  await sleep(50);
  await interrupted;
  process.kill(process.pid, "SIGINT");
  if (scenario === "hang") await release.promise;
  console.log("delivery-complete");
  return "delivered";
}
export async function listenWorkerMetrics() {
  if (scenario === "metrics-start-failed")
    throw new Error("synthetic-private-driver-detail");
  return async () => {};
}
export function createRuntimeTelemetry() {
  return {
    metricsText: () => "",
    telemetry: source.telemetry,
    finalize: async () => {
      console.log("finalize");
      return (
        scenario !== "finalize-failed" &&
        scenario !== "finalize-and-close-failed"
      );
    },
    measurementValid: () => {
      console.log("valid");
      return scenario !== "measurement-invalid";
    },
  };
}
export default function testServer() {
  const app = Fastify();
  app.addHook("preClose", async () => {
    console.log("draining");
    if (scenario !== "api-listen-failed") process.kill(process.pid, "SIGINT");
    if (scenario !== "hang") setImmediate(() => release.resolve());
  });
  Object.assign(app, {
    listen: async () => {
      await app.ready();
      if (scenario === "api-listen-failed")
        throw new Error("synthetic-private-driver-detail");
      setImmediate(() => void request(app));
    },
  });
  return app;
}
async function request(app: FastifyInstance) {
  const timestamp = Math.floor(Date.now() / 1000);
  const raw = JSON.stringify({
    id: "evt_fixture01",
    type: "charge.captured",
    created: timestamp,
    data: {
      object: {
        id: "ch_fixture",
        payment_intent: "pi_fixture",
        amount_captured: 123,
        currency: "usd",
      },
    },
  });
  const signature = createHmac("sha256", secret)
    .update(timestamp + "." + raw)
    .digest("hex");
  const response = await app.inject({
    method: "POST",
    url: "/webhooks/" + connection._id,
    payload: raw,
    headers: {
      "content-type": "application/json",
      "stripe-signature": "t=" + timestamp + ",v1=" + signature,
    },
  });
  console.log("http-" + response.statusCode);
}
const replacements = new Set([
  "fastify",
  "./config.ts",
  "../config.ts",
  "./db/payments.ts",
  "./process.ts",
  "./queue.ts",
  "./db/client.ts",
  "../db/client.ts",
  "./db/migrate.ts",
  "../db/migrate.ts",
  "./telemetry-runtime.ts",
  "../telemetry-runtime.ts",
  "../metrics.ts",
]);
if (slotCase) replacements.add("node:timers/promises");
registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.endsWith("/main.ts") && replacements.has(specifier))
      return { url: import.meta.url, shortCircuit: true };
    return next(specifier, context);
  },
});
