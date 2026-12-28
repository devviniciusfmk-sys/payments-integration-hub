import { execFileSync } from "node:child_process";

const raw = execFileSync("npm", ["ls", "graphql", "--all", "--json"], {
  encoding: "utf8",
});
const versions = new Set<string>();

function walk(node: unknown, name?: string): void {
  if (node === null || typeof node !== "object") {
    return;
  }
  const record = node as {
    version?: string;
    dependencies?: Record<string, unknown>;
  };
  if (name === "graphql" && typeof record.version === "string") {
    versions.add(record.version);
  }
  for (const [childName, child] of Object.entries(record.dependencies ?? {})) {
    walk(child, childName);
  }
}

walk(JSON.parse(raw));
if (versions.size !== 1) {
  console.error(`graphql versions: ${[...versions].join(",") || "none"}`);
  process.exit(1);
}
console.log(`graphql@${[...versions][0]}`);
