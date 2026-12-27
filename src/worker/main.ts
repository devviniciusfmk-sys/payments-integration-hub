import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { loadConfig } from "../config.ts";
import { createMongoClient } from "../db/client.ts";
import { workerMigrationsReady } from "../db/migrate.ts";
import { listenWorkerMetrics } from "../metrics.ts";
import { measurementShutdown } from "../shutdown.ts";
import { workOnce } from "./process.ts";

const cfg = loadConfig();
const client = createMongoClient(cfg.mongodbUri);
let runtime:
  | Awaited<
      ReturnType<
        typeof import("../telemetry-runtime.ts").createRuntimeTelemetry
      >
    >
  | undefined;
const shutdown = measurementShutdown(cfg.telemetryEnabled, () =>
  client.close(),
);
let closeMetrics: (() => Promise<void>) | undefined;
let ready = false;
let stopping = false;
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    shutdown.start(ready);
  });
async function run() {
  await client.connect();
  if (stopping) return;
  const db = client.db(cfg.mongodbDb);
  if (!(await workerMigrationsReady(db))) throw new Error("Migration required");
  if (stopping) return;
  if (cfg.telemetryEnabled) {
    const { createRuntimeTelemetry } = await import("../telemetry-runtime.ts");
    runtime = createRuntimeTelemetry();
    closeMetrics = await listenWorkerMetrics(runtime.metricsText);
  }
  let claimCount = 0;
  let claimTotalMs = 0;
  const observeClaim = runtime
    ? (durationMs: number) => {
        claimCount++;
        claimTotalMs += durationMs;
      }
    : undefined;
  const worker = randomUUID();
  ready = !stopping;
  while (!stopping) {
    try {
      const state = await workOnce(
        db,
        worker,
        cfg,
        observeClaim,
        runtime?.telemetry,
      );
      if (state === "signing_unavailable")
        console.error("Delivery deferred: signing key unavailable or invalid");
      if (state === "idle") await sleep(250);
      if (state === "lost_lease") console.warn("delivery lease expired");
    } catch {
      console.error("Worker iteration failed");
      await sleep(1000);
    }
  }
  if (observeClaim) console.info({ claimCount, claimTotalMs });
}
try {
  await run();
} catch {
  console.error("Worker startup failed");
  process.exitCode = 1;
}
try {
  if (runtime && (!(await runtime.finalize()) || !runtime.measurementValid()))
    throw new Error("Telemetry measurement incomplete");
} catch {
  console.error("Worker telemetry finalization failed");
  process.exitCode = 1;
}
try {
  try {
    await closeMetrics?.();
  } finally {
    await shutdown.finish();
  }
} catch {
  console.error("Worker database close failed");
  process.exitCode = 1;
}

if (runtime && ready && !process.exitCode)
  console.info("Telemetry drain accepted");
