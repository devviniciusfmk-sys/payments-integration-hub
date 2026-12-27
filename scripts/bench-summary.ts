import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { buildSeries } from "./bench/series.ts";

const paths = process.argv.slice(2).map((p) => resolve(p));
assert(
  paths.length === 5 && paths.every((p) => dirname(p) === dirname(paths[0])),
  "Supply the five original reports from one directory",
);
const series = buildSeries(
  paths.map((p) => ({ name: basename(p), raw: readFileSync(p, "utf8") })),
);
const output = join(
  dirname(paths[0]),
  `summary-${series.sha.slice(0, 12)}.json`,
);
writeFileSync(output, JSON.stringify(series, null, 2) + "\n", {
  flag: "wx",
  mode: 0o600,
});
console.log(output);
