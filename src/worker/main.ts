import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { loadConfig } from "../config.ts";
import { createMongoClient } from "../db/client.ts";
import { workerMigrationsReady } from "../db/migrate.ts";
import { listenWorkerMetrics } from "../metrics.ts";
import { measurementShutdown } from "../shutdown.ts";
import { processClaim } from "./process.ts";
import { claim, type Job } from "./queue.ts";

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
let wake: (() => void) | undefined;
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => {
    if (stopping) return;
    stopping = true;
    wake?.();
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
  const active = new Set<Promise<void>>();
  const byEndpoint = new Map<string, number>();
  function start(job: Job) {
    byEndpoint.set(job.endpointId, (byEndpoint.get(job.endpointId) ?? 0) + 1);
    const task = processClaim(db, job, cfg, runtime?.telemetry)
      .then((state) => {
        if (state === "signing_unavailable")
          console.error(
            "Delivery deferred: signing key unavailable or invalid",
          );
        if (state === "lost_lease") console.warn("delivery lease expired");
      })
      .catch(() => console.error("Worker delivery failed"))
      .finally(() => {
        active.delete(task);
        const remaining = (byEndpoint.get(job.endpointId) ?? 1) - 1;
        if (remaining) byEndpoint.set(job.endpointId, remaining);
        else byEndpoint.delete(job.endpointId);
        wake?.();
      });
    active.add(task);
  }
  try {
    while (!stopping) {
      if (active.size >= cfg.workerConcurrency) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
        continue;
      }
      const saturated = [...byEndpoint]
        .filter(([, count]) => count >= cfg.workerEndpointConcurrency)
        .map(([id]) => id);
      try {
        const started = performance.now();
        // One admission at a time: a successful lease always has a free slot.
        const activeBeforeClaim = active.size;
        const job = await claim(db, worker, cfg.leaseMs, saturated);
        if (job) {
          observeClaim?.(performance.now() - started);
          start(job);
        } else if (!stopping && active.size === activeBeforeClaim) {
          // Only this loop admits jobs. A smaller set means a slot already
          // opened during the claim, so the filter must be rebuilt immediately.
          const timer = new AbortController();
          const slot = new Promise<void>((resolve) => {
            wake = resolve;
          });
          try {
            await Promise.race([
              slot,
              sleep(250, undefined, { signal: timer.signal }),
            ]);
          } finally {
            wake = undefined;
            timer.abort();
          }
        }
      } catch {
        console.error("Worker iteration failed");
        if (!stopping) await sleep(1000);
      }
    }
  } finally {
    await Promise.all(active);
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
