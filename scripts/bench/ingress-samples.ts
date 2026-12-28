import assert from "node:assert/strict";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { p95 } from "./measure.ts";

function integer(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
) {
  const value = raw === undefined ? fallback : Number(raw);
  assert(
    (raw === undefined || /^[1-9]\d*$/.test(raw)) &&
      Number.isSafeInteger(value) &&
      value >= min &&
      value <= max,
    "Invalid benchmark workload",
  );
  return value;
}

export function benchWorkload(env: NodeJS.ProcessEnv) {
  const requests = integer(env.BENCH_REQUESTS, 300, 3, 600);
  const round =
    env.BENCH_ROUND === undefined
      ? undefined
      : integer(env.BENCH_ROUND, 0, 1, 5);
  const concurrency = integer(env.BENCH_CONCURRENCY, requests, 1, requests);
  if (round !== undefined)
    assert(
      requests === 600 && concurrency === 600,
      "Scaling rounds require 600 requests at concurrency 600",
    );
  return {
    requests,
    uniqueEvents: Math.floor(requests / 3),
    concurrency,
    round,
  };
}

export async function measureBurst(
  workload: ReturnType<typeof benchWorkload>,
  post: (event: number) => Promise<{ status: string; latencyMs: number }>,
  now = () => performance.now(),
) {
  const start = now();
  let next = 0;
  const samples = [];
  const jobs = await Promise.allSettled(
    Array.from({ length: workload.concurrency }, async () => {
      const results = [];
      while (next < workload.requests) {
        const index = next++;
        const clientQueueMs = now() - start;
        const response = await post(index % workload.uniqueEvents);
        results.push({ ...response, clientQueueMs, elapsedMs: now() - start });
      }
      return results;
    }),
  );
  for (const job of jobs) {
    if (job.status === "rejected") throw job.reason;
    samples.push(...job.value);
  }
  return samples;
}

export function ingressTails(
  samples: Awaited<ReturnType<typeof measureBurst>>,
  databaseCommands: number[],
) {
  return {
    latencyP95Ms: p95(samples.map((s) => s.latencyMs)),
    endToEndP95Ms: p95(samples.map((s) => s.elapsedMs)),
    clientQueueP95Ms: p95(samples.map((s) => s.clientQueueMs)),
    acceptedP95Ms: p95(
      samples.filter((s) => s.status === "accepted").map((s) => s.latencyMs),
    ),
    duplicateP95Ms: p95(
      samples.filter((s) => s.status === "duplicate").map((s) => s.latencyMs),
    ),
    databaseCommandP95Ms: p95(databaseCommands),
    databaseCommands: databaseCommands.length,
  };
}

export function externalOutput(folder: string, checkout = process.cwd()) {
  assert(isAbsolute(folder), "Use an absolute external directory");
  const target = realpathSync(folder);
  const path = relative(realpathSync(checkout), target);
  assert(
    statSync(target).isDirectory() &&
      (path === ".." || path.startsWith(".." + sep)),
    "Use an existing directory outside the checkout",
  );
  return target;
}
