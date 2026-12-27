import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { checkScalingEvidence } from "./bench/scaling-evidence.ts";

function markdownFiles(dir: string): string[] {
  if (!existsSync(dir)) {
    return [];
  }
  const found: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      found.push(...markdownFiles(path));
    } else if (entry.endsWith(".md")) {
      found.push(path);
    }
  }
  return found;
}

const files = ["README.md", ...markdownFiles("docs")];
const linkRe = /\[[^\]]+\]\(([^)]+)\)/g;
let failed = false;
for (const file of files) {
  const text = readFileSync(file, "utf8");
  if (file === join("docs", "SCALING.md")) {
    for (const error of checkScalingEvidence(text, (path) =>
      readFileSync(resolve(dirname(file), path), "utf8"),
    )) {
      console.error(error);
      failed = true;
    }
  }
  for (const match of text.matchAll(linkRe)) {
    const raw = match[1]?.split("#")[0]?.trim() ?? "";
    if (
      raw.length === 0 ||
      raw.startsWith("http:") ||
      raw.startsWith("https:") ||
      raw.startsWith("mailto:")
    ) {
      continue;
    }
    const target = resolve(dirname(file), raw);
    if (!existsSync(target)) {
      console.error(`missing link ${raw} in ${file}`);
      failed = true;
    }
  }
}
process.exit(failed ? 1 : 0);
