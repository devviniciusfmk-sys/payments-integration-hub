import assert from "node:assert/strict";
import { buildSeries } from "./series.ts";

const reference =
  /\[([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\]\((\.\.\/bench\/results\/[a-zA-Z0-9_-]+\.json)#([a-zA-Z]+[a-zA-Z0-9]*(?:\.[a-zA-Z]+[a-zA-Z0-9]*)+)\)/g;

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
  const prose = text
    .replace(reference, (_, number, path, metric) => {
      try {
        if (!reports.has(path)) {
          const summary = JSON.parse(read(path));
          assert.equal(
            path,
            `../bench/results/summary-${summary.sha.slice(0, 12)}.json`,
          );
          assert(Array.isArray(summary.rounds) && summary.rounds.length === 5);
          const originals = summary.rounds.map(({ file }: { file: string }) => {
            assert(
              typeof file === "string" && /^[A-Za-z0-9_-]+\.json$/.test(file),
            );
            return { name: file, raw: read(`../bench/results/${file}`) };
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
          exact !== Number(number)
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
  if (reports.size > 1)
    errors.push("scaling figures must use one bench result");
  if (/\p{Decimal_Number}/u.test(prose))
    errors.push("uncited number in docs/SCALING.md");
  return errors;
}
