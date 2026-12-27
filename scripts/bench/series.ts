import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { z } from "zod";

const count = z.int().positive();
const duration = z.number().nonnegative();
const report = z.object({
  sha: z.string().regex(/^[0-9a-f]{40}$/),
  round: z.int().min(1).max(5),
  startedAt: z.iso.datetime(),
  elapsedMs: count,
  machine: z
    .object({
      nodeVersion: z.string(),
      mongoVersion: z.string(),
      mongoContainerImage: z.string(),
    })
    .catchall(z.unknown()),
  workload: z.object({
    requests: z.literal(600),
    uniqueEvents: count,
    concurrency: z.literal(600),
    endpointCount: count,
    workers: count,
  }),
  ingress: z.object({
    elapsedMs: z.number().positive(),
    requestsPerSecond: z.number().positive(),
    latencyP95Ms: duration,
    endToEndP95Ms: duration,
    clientQueueP95Ms: duration,
    acceptedP95Ms: duration,
    duplicateP95Ms: duration,
    databaseCommandP95Ms: duration,
    databaseCommands: count,
    accepted: count,
    duplicate: count,
    events: count,
    queued: count,
  }),
  deliveries: z.object({
    elapsedMs: z.number().positive(),
    succeeded: count,
    deliveriesPerSecond: z.number().positive(),
    claimP95Ms: duration,
  }),
  reconciliation: z.object({
    withinTransactionLimit: z.literal(true),
    transactionMs: z.number().positive(),
    transactionLimitMs: z.literal(10000),
  }),
});

export function buildSeries(files: { name: string; raw: string }[]) {
  assert.equal(files.length, 5, "Five original reports required");
  const entries = files
    .map(({ name, raw }) => {
      const r = report.parse(JSON.parse(raw));
      const timestamp = r.startedAt.replaceAll(":", "").replace(".", "-");
      assert.equal(
        name,
        `${timestamp}-${r.sha.slice(0, 12)}.json`,
        "Original filename mismatch",
      );
      assert.equal(
        r.ingress.requestsPerSecond,
        (r.workload.requests * 1000) / r.ingress.elapsedMs,
      );
      assert.equal(r.ingress.accepted, Math.floor(r.workload.requests / 3));
      assert.equal(r.workload.uniqueEvents, r.ingress.accepted);
      assert.equal(r.ingress.events, r.ingress.accepted);
      assert.equal(
        r.ingress.accepted + r.ingress.duplicate,
        r.workload.requests,
      );
      assert.equal(
        r.ingress.queued,
        r.workload.endpointCount * r.ingress.events,
      );
      assert.equal(r.deliveries.succeeded, r.ingress.queued);
      assert.equal(
        r.deliveries.deliveriesPerSecond,
        (r.deliveries.succeeded * 1000) / r.deliveries.elapsedMs,
      );
      assert(
        r.workload.concurrency <= r.workload.requests &&
          r.reconciliation.transactionMs <= r.reconciliation.transactionLimitMs,
      );
      return {
        r,
        name,
        sha256: createHash("sha256").update(raw).digest("hex"),
      };
    })
    .sort((a, b) => a.r.round - b.r.round);
  const first = entries[0].r;
  let lastEnd = 0;
  for (const [i, { r }] of entries.entries()) {
    assert.equal(r.round, i + 1, "Duplicate or missing round");
    assert.equal(r.sha, first.sha, "Mixed source revisions");
    assert.deepEqual(r.workload, first.workload, "Different workloads");
    assert.deepEqual(r.machine, first.machine, "Different environments");
    const start = Date.parse(r.startedAt);
    assert(start >= lastEnd, "Rounds overlap or are out of order");
    lastEnd = start + r.elapsedMs;
  }
  return {
    sha: first.sha,
    rounds: entries.map(({ r, name, sha256 }) => ({
      round: r.round,
      file: name,
      sha256,
    })),
    workload: first.workload,
    ingress: {
      worstLatencyP95Ms: Math.max(
        ...entries.map(({ r }) => r.ingress.latencyP95Ms),
      ),
      worstEndToEndP95Ms: Math.max(
        ...entries.map(({ r }) => r.ingress.endToEndP95Ms),
      ),
      worstClientQueueP95Ms: Math.max(
        ...entries.map(({ r }) => r.ingress.clientQueueP95Ms),
      ),
      worstAcceptedP95Ms: Math.max(
        ...entries.map(({ r }) => r.ingress.acceptedP95Ms),
      ),
      worstDuplicateP95Ms: Math.max(
        ...entries.map(({ r }) => r.ingress.duplicateP95Ms),
      ),
      worstDatabaseCommandP95Ms: Math.max(
        ...entries.map(({ r }) => r.ingress.databaseCommandP95Ms),
      ),
      lowestRequestsPerSecond: Math.min(
        ...entries.map(({ r }) => r.ingress.requestsPerSecond),
      ),
    },
    deliveries: {
      lowestDeliveriesPerSecond: Math.min(
        ...entries.map(({ r }) => r.deliveries.deliveriesPerSecond),
      ),
      worstClaimP95Ms: Math.max(
        ...entries.map(({ r }) => r.deliveries.claimP95Ms),
      ),
    },
  };
}
