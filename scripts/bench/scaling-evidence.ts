import assert from "node:assert/strict";
import { buildSeries } from "./series.ts";

const reference =
  /\[([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\]\((evidence\/bench\/[a-zA-Z0-9_-]+\.json)#([a-zA-Z]+[a-zA-Z0-9]*(?:\.[a-zA-Z]+[a-zA-Z0-9]*)+)\)/g;

function matchesMetric(value: number, label: string): boolean {
  if (value === Number(label)) return true;
  if (!/^\d+(?:\.\d+)?$/.test(label)) return false;
  const decimals = label.split(".")[1]?.length ?? 0;
  return decimals <= 6 && value.toFixed(decimals) === label;
}

function lookup(report: unknown, key: string) {
  let item = report;
  for (const segment of key.split(".")) {
    if (!item || typeof item !== "object" || !Object.hasOwn(item, segment))
      return;
    item = (item as Record<string, unknown>)[segment];
  }
  return item;
}

export function checkScalingEvidence(
  text: string,
  read: (path: string) => string,
): string[] {
  const errors: string[] = [];
  const reports = new Map<string, unknown>();
  const sweepShas = new Set<string>();
  const prose = text
    // Scenario labels are workload multipliers, never observed results.
    .replace(/^\| (?:10|100)x estimate \|/gm, "| estimate |")
    .replace(reference, (_, number, path, metric) => {
      try {
        // The concurrency sweep is a single run, separate from the five-round summary.
        const sweep = /^evidence\/bench\/concurrency-([1-9]\d*)\.json$/.exec(
          path,
        );
        if (sweep) {
          const run = JSON.parse(read(path));
          assert.equal(run.workload.concurrency, Number(sweep[1]));
          assert.equal(
            run.workload.requests,
            run.ingress.accepted + run.ingress.duplicate,
          );
          assert(run.ingress.elapsedMs > 0);
          const rate = (run.workload.requests * 1000) / run.ingress.elapsedMs;
          assert(Math.abs(rate - run.ingress.requestsPerSecond) < 1e-8);
          assert.equal(metric, "ingress.requestsPerSecond");
          assert(matchesMetric(run.ingress.requestsPerSecond, number));
          sweepShas.add(run.sha);
          return "";
        }
        if (!reports.has(path)) {
          const summary = JSON.parse(read(path));
          assert.equal(
            path,
            `evidence/bench/summary-${summary.sha.slice(0, 12)}.json`,
          );
          assert(Array.isArray(summary.rounds) && summary.rounds.length === 5);
          const originals = summary.rounds.map(({ file }: { file: string }) => {
            assert(
              typeof file === "string" && /^[A-Za-z0-9_-]+\.json$/.test(file),
            );
            return { name: file, raw: read(`evidence/bench/${file}`) };
          });
          assert.deepEqual(summary, buildSeries(originals));
          reports.set(path, summary);
        }
        const result = reports.get(path);
        const sha = lookup(result, "sha");
        const exact = lookup(result, metric);
        if (
          typeof sha !== "string" ||
          !/^[a-f0-9]{40}$/.test(sha) ||
          !path.endsWith(`-${sha.slice(0, 12)}.json`) ||
          typeof exact !== "number" ||
          !Number.isFinite(exact) ||
          !matchesMetric(exact, number)
        ) {
          errors.push(
            `number without matching bench evidence: ${number} (${metric})`,
          );
        }
      } catch {
        errors.push(`bench evidence cannot be read: ${path}`);
      }
      return "";
    })
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  for (const sha of sweepShas) {
    if (![...reports.values()].some((report) => lookup(report, "sha") === sha))
      errors.push("concurrency sweep must match the measured summary commit");
  }
  if (reports.size > 1)
    errors.push("scaling figures must use one bench result");
  if (/\p{Decimal_Number}/u.test(prose))
    errors.push("uncited number in docs/SCALING.md");
  return errors;
}
