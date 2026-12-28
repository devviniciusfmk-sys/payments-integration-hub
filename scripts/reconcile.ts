import { readFile } from "node:fs/promises";
import { createMongoClient } from "../src/db/client.ts";
import {
  mongoTarget,
  reconciliationMigrationReady,
} from "../src/db/migrate.ts";
import {
  fileGateway,
  type Gateway,
  scopeSchema,
} from "../src/reconciliation/gateway.ts";
import { reconcile } from "../src/reconciliation/run.ts";

async function main() {
  const [tenantId, provider, snapshotPath, ...extra] = process.argv.slice(2);
  const scope = scopeSchema.safeParse({ tenantId, provider });
  if (!scope.success || !snapshotPath || extra.length) {
    console.error(
      "Usage: npm run reconcile -- <tenant> <provider> <snapshot.json>",
    );
    return 1;
  }
  let gateway: Gateway;
  try {
    gateway = fileGateway(await readFile(snapshotPath, "utf8"));
  } catch {
    gateway = {
      list() {
        throw new Error("Invalid gateway snapshot");
      },
    };
  }
  const target = mongoTarget(process.env);
  if ("error" in target) {
    console.error(target.error);
    return 1;
  }
  const client = createMongoClient(target.uri);
  try {
    await client.connect();
    const db = client.db(target.dbName);
    if (!(await reconciliationMigrationReady(db))) {
      console.error("Apply reconciliation migration before running the job");
      return 1;
    }
    const result = await reconcile(db, gateway, scope.data);
    console.log(JSON.stringify(result));
    return result.aborted ? 1 : 0;
  } finally {
    await client.close();
  }
}

try {
  process.exitCode = await main();
} catch {
  console.error("Reconciliation did not complete");
  process.exitCode = 1;
}
