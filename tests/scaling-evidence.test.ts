import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
  benchWorkload,
  externalOutput,
  ingressTails,
  measureBurst,
} from "../scripts/bench/ingress-samples.ts";
import { checkScalingEvidence } from "../scripts/bench/scaling-evidence.ts";
import { buildSeries } from "../scripts/bench/series.ts";

function fixture() {
  const sha = "a".repeat(40);
  const originals = Array.from({ length: 5 }, (_, i) => {
    const startedAt = new Date(Date.UTC(2020, 0, 1 + i)).toISOString();
    return {
      name: `${startedAt.replaceAll(":", "").replace(".", "-")}-${sha.slice(0, 12)}.json`,
      raw: JSON.stringify({
        sha,
        round: i + 1,
        startedAt,
        elapsedMs: 6000,
        machine: {
          nodeVersion: "fixture",
          mongoVersion: "fixture",
          mongoContainerImage: "fixture",
        },
        workload: {
          requests: 600,
          concurrency: 600,
          uniqueEvents: 200,
          endpointCount: 2,
          workers: 8,
        },
        ingress: {
          elapsedMs: 500,
          requestsPerSecond: 1200,
          latencyP95Ms: 5 + i,
          endToEndP95Ms: 10 + i,
          clientQueueP95Ms: 1,
          acceptedP95Ms: 2,
          duplicateP95Ms: 3,
          databaseCommandP95Ms: 1,
          databaseCommands: 15,
          accepted: 200,
          duplicate: 400,
          events: 200,
          queued: 400,
        },
        deliveries: {
          elapsedMs: 4000,
          succeeded: 400,
          deliveriesPerSecond: 100,
          claimP95Ms: 2.738,
        },
        reconciliation: {
          withinTransactionLimit: true,
          transactionMs: 2,
          transactionLimitMs: 10000,
        },
      }),
    };
  });
  const path = `evidence/bench/summary-${sha.slice(0, 12)}.json`;
  const summary = buildSeries(originals);
  const files = new Map(
    originals.map((f) => ["evidence/bench/" + f.name, f.raw]),
  );
  files.set(path, JSON.stringify(summary));
  const read = (p: string) => {
    const s = files.get(p);
    if (s === undefined) throw Error("missing");
    return s;
  };
  const citation = `[9](${path}#ingress.worstLatencyP95Ms)`;
  return { originals, path, summary, files, read, citation };
}
test("checks every original and recalculates the cited summary", () => {
  const { read, citation, files, originals, path, summary } = fixture();
  expect(checkScalingEvidence("Unmeasured.", read)).toEqual([]);
  expect(checkScalingEvidence(citation, read)).toEqual([]);
  for (const invalid of [
    "9 ms",
    citation.replace("[9]", "[8]"),
    citation.replace("summary-", "original-"),
  ])
    expect(checkScalingEvidence(invalid, read)).not.toEqual([]);
  files.set(
    path,
    JSON.stringify({
      ...summary,
      ingress: { ...summary.ingress, worstLatencyP95Ms: 11 },
    }),
  );
  expect(
    checkScalingEvidence(citation.replace("[9]", "[11]"), read),
  ).not.toEqual([]);
  files.set(path, JSON.stringify(summary));
  files.set("evidence/bench/" + originals[3].name, originals[3].raw + " ");
  expect(checkScalingEvidence(citation, read)).not.toEqual([]);
  files.delete("evidence/bench/" + originals[3].name);
  expect(checkScalingEvidence(citation, read)).not.toEqual([]);
});
test("allows only correctly rounded values and explicit estimate labels", () => {
  const { read, path } = fixture();
  const claim = (n: string) => `[${n}](${path}#deliveries.worstClaimP95Ms)`;
  for (const n of ["3", "2.7", "2.74", "2.738"])
    expect(checkScalingEvidence(claim(n), read)).toEqual([]);
  for (const n of ["2", "2.8", "2.73", "2.739", "3e0"])
    expect(checkScalingEvidence(claim(n), read)).not.toEqual([]);
  expect(
    checkScalingEvidence(
      "| 10x estimate | text |\n| 100x estimate | text |",
      read,
    ),
  ).toEqual([]);
  for (const raw of [
    "| 10x |",
    "| 100x estimate | 20 ms |",
    claim("3").replace("evidence/bench/", "../bench/results/"),
  ])
    expect(checkScalingEvidence(raw, read)).not.toEqual([]);
});

test("checks the sweep against elapsed time and the baseline commit", () => {
  const { files, read, citation, summary } = fixture();
  const path = "evidence/bench/concurrency-10.json";
  const text = citation + " [381](" + path + "#ingress.requestsPerSecond)";
  const run = {
    sha: summary.sha,
    workload: { requests: 600, concurrency: 10 },
    ingress: {
      accepted: 200,
      duplicate: 400,
      elapsedMs: 1576,
      requestsPerSecond: 600000 / 1576,
    },
  };
  files.set(path, JSON.stringify(run));
  expect(checkScalingEvidence(text, read)).toEqual([]);
  expect(checkScalingEvidence(text.replace("381", "382"), read)).not.toEqual(
    [],
  );
  files.set(path, JSON.stringify({ ...run, sha: "b".repeat(40) }));
  expect(checkScalingEvidence(text, read)).not.toEqual([]);
  run.ingress.elapsedMs = 400;
  files.set(path, JSON.stringify(run));
  expect(checkScalingEvidence(text, read)).not.toEqual([]);
});

test("rejects repeated rounds, different workload, small loads and mixed SHA", () => {
  const { originals } = fixture();
  expect(() => buildSeries(originals.slice(1))).toThrow();
  type MutableReport = {
    round: number;
    sha: string;
    workload: { requests: number; concurrency: number };
    reconciliation: { withinTransactionLimit: boolean };
  };
  for (const change of [
    (r: MutableReport) => (r.round = 1),
    (r: MutableReport) => (r.sha = "a".repeat(39) + "b"),
    (r: MutableReport) => (r.workload.concurrency = 1),
    (r: MutableReport) => (r.workload.requests = 300),
    (r: MutableReport) => (r.reconciliation.withinTransactionLimit = false),
  ]) {
    const last = JSON.parse(originals[4].raw);
    change(last);
    expect(() =>
      buildSeries([
        ...originals.slice(0, 4),
        { ...originals[4], raw: JSON.stringify(last) },
      ]),
    ).toThrow();
  }
});
test("separates client queue, total elapsed, response classes and database commands", async () => {
  let clock = 0,
    posts = 0;
  const samples = await measureBurst(
    benchWorkload({ BENCH_REQUESTS: "3", BENCH_CONCURRENCY: "1" }),
    async () => {
      clock += 2;
      return { status: posts++ === 0 ? "accepted" : "duplicate", latencyMs: 1 };
    },
    () => clock,
  );
  expect(ingressTails(samples, [3, 8])).toEqual({
    latencyP95Ms: 1,
    endToEndP95Ms: 6,
    clientQueueP95Ms: 4,
    acceptedP95Ms: 1,
    duplicateP95Ms: 1,
    databaseCommandP95Ms: 8,
    databaseCommands: 2,
  });
  for (const env of [
    { BENCH_ROUND: "1" },
    { BENCH_REQUESTS: "601" },
    { BENCH_ROUND: "6" },
    { BENCH_REQUESTS: "600", BENCH_CONCURRENCY: "601" },
  ])
    expect(() => benchWorkload(env)).toThrow();
});

test("rejects an external alias pointing into the checkout", () => {
  const root = mkdtempSync(join(tmpdir(), "hub-path-"));
  const checkout = join(root, "repo");
  mkdirSync(checkout);
  const inside = join(checkout, "dist");
  mkdirSync(inside);
  const alias = join(root, "alias");
  symlinkSync(inside, alias);
  expect(() => externalOutput(alias, checkout)).toThrow();
  expect(externalOutput(root, checkout)).toEqual(root);
});
