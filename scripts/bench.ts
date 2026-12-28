import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { up as initMongo } from "../migrations/0001-collections.ts";
import { up as initWorker } from "../migrations/0002-circuit-history.ts";
import { up as initReconciliation } from "../migrations/0003-discrepancy-open-key.ts";
import { workOnce } from "../src/worker/process.ts";
import {
  benchWorkload,
  externalOutput,
  ingressTails,
  measureBurst,
} from "./bench/ingress-samples.ts";
import { mongoDelta, mongoMeter, p95 } from "./bench/measure.ts";
import {
  measureReconciliation,
  seedProjection,
} from "./bench/reconciliation.ts";
import { benchMachine, cleanGitSha } from "./bench/system.ts";
import {
  benchScope,
  endpointCount,
  withWebhookFixture,
} from "./bench/webhooks.ts";
import { localReplicaUri, withFixtureDb } from "./local-fixture-db.ts";

async function completeAll<T>(jobs: Promise<T>[]): Promise<T[]> {
  return (await Promise.allSettled(jobs)).map((job) => {
    if (job.status === "rejected") throw job.reason;
    return job.value;
  });
}

async function main() {
  const sha = cleanGitSha();
  const uri = localReplicaUri(process.env.BENCH_MONGO_URI, "BENCH_MONGO_URI");
  const machine = benchMachine(uri, process.env.BENCH_MONGO_CONTAINER);
  const startedAt = new Date();
  const workload = benchWorkload(process.env);
  const { requests, uniqueEvents, round, concurrency } = workload;
  const requestedFolder = process.env.BENCH_OUTPUT_DIR ?? "bench/results";
  const folder =
    round === undefined ? requestedFolder : externalOutput(requestedFolder);
  const workers = 8;
  const expectedDeliveries = uniqueEvents * endpointCount;

  const report = await withFixtureDb(uri, "h_bench", async (db) => {
    const measureMongo = mongoMeter(db, machine.mongoPid);
    await initMongo(db);
    await initWorker(db);
    await initReconciliation(db);

    async function phase<T>(run: () => Promise<T>) {
      const before = await measureMongo();
      const start = performance.now();
      const values = await run();
      const elapsedMs = performance.now() - start;
      const after = await measureMongo();
      return { values, elapsedMs, mongo: mongoDelta(before, after) };
    }

    return withWebhookFixture(
      db,
      async ({ post, deliveries, workerConfig }) => {
        const { tenantId } = benchScope;
        const commands: number[] = [];
        const observe = (event: { duration: number }) =>
          commands.push(event.duration);
        const entry = await phase(async () => {
          db.client.on("commandSucceeded", observe);
          db.client.on("commandFailed", observe);
          try {
            return await measureBurst(workload, post);
          } finally {
            db.client.off("commandSucceeded", observe);
            db.client.off("commandFailed", observe);
          }
        });
        const accepted = entry.values.filter(
          ({ status }) => status === "accepted",
        ).length;
        const duplicate = entry.values.filter(
          ({ status }) => status === "duplicate",
        ).length;
        assert.equal(accepted, uniqueEvents);
        assert.equal(duplicate, requests - uniqueEvents);
        const events = await db
          .collection("events")
          .countDocuments({ tenantId });
        const queued = await db
          .collection("deliveries")
          .countDocuments({ tenantId, status: "PENDING" });
        assert.equal(events, uniqueEvents);
        assert.equal(queued, expectedDeliveries);

        let remaining = queued;
        const claimSamples: number[] = [];
        const worker = await phase(() =>
          completeAll(
            Array.from({ length: workers }, async (_, index) => {
              while (remaining > 0) {
                remaining--;
                assert.equal(
                  await workOnce(
                    db,
                    `bench-${index}`,
                    workerConfig,
                    (duration) => claimSamples.push(duration),
                  ),
                  "completed",
                );
              }
            }),
          ),
        );
        const succeeded = await db
          .collection("deliveries")
          .countDocuments({ tenantId, status: "SUCCEEDED" });
        assert.equal(succeeded, expectedDeliveries);
        assert.equal(deliveries.size, succeeded);
        assert.equal(claimSamples.length, succeeded);

        const seeded = await seedProjection(db, uniqueEvents);
        const reconciliation = await phase(() =>
          measureReconciliation(db, seeded),
        );
        return {
          sha,
          round,
          startedAt: startedAt.toISOString(),
          elapsedMs: Date.now() - startedAt.getTime(),
          command: `BENCH_REQUESTS=${requests} BENCH_CONCURRENCY=${concurrency} ${round ? `BENCH_ROUND=${round} BENCH_OUTPUT_DIR=<external-directory> ` : ""}BENCH_MONGO_CONTAINER=<container> BENCH_MONGO_URI='${uri}' npm run bench`,
          machine: {
            ...machine.report,
            mongoVersion: (await measureMongo()).version,
          },
          workload: {
            requests,
            uniqueEvents,
            endpointCount,
            workers,
            concurrency,
          },
          ingress: {
            elapsedMs: entry.elapsedMs,
            requestsPerSecond: (requests * 1000) / entry.elapsedMs,
            ...ingressTails(entry.values, commands),
            accepted,
            duplicate,
            events,
            queued,
            mongo: entry.mongo,
          },
          deliveries: {
            elapsedMs: worker.elapsedMs,
            succeeded,
            deliveriesPerSecond: (succeeded * 1000) / worker.elapsedMs,
            claimP95Ms: p95(claimSamples),
            mongo: worker.mongo,
          },
          reconciliation: {
            elapsedMs: reconciliation.elapsedMs,
            ...reconciliation.values,
            mongo: reconciliation.mongo,
          },
        };
      },
    );
  });

  await mkdir(folder, { recursive: true });
  const name = startedAt.toISOString().replaceAll(":", "").replace(".", "-");
  const path = join(folder, `${name}-${sha.slice(0, 12)}.json`);
  await writeFile(path, `${JSON.stringify(report, null, 2)}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  console.log(JSON.stringify(report));
  console.log(path);
  return report.reconciliation.withinTransactionLimit ? 0 : 1;
}

try {
  process.exitCode = await main();
} catch (error) {
  // Do not print MongoDB errors, driver connection strings or gateway payloads.
  console.error(
    error instanceof assert.AssertionError
      ? error.message
      : "Bench did not complete",
  );
  process.exitCode = 1;
}
