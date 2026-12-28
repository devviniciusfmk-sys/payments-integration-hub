import { createMongoClient } from "../src/db/client.ts";
import { workerMigrationsReady } from "../src/db/migrate.ts";
import { checkEndpoint, objectives } from "../src/graphql/slo.ts";
import type { Endpoint } from "../src/worker/secrets.ts";

async function check() {
  const limits = objectives(process.env);
  const uri =
    process.env.MONGODB_URI ?? "mongodb://rs0:27017/hub?replicaSet=rs0";
  const name = process.env.MONGODB_DB ?? "hub";
  if (!/^[a-z][a-z0-9_]{0,38}$/.test(name)) throw new Error("Invalid database");
  const client = createMongoClient(uri);
  try {
    await client.connect();
    const db = client.db(name);
    if (!(await workerMigrationsReady(db)))
      throw new Error("Migrations required");
    const { localTime } = await db.command({ hello: 1 });
    if (!(localTime instanceof Date))
      throw new Error("Server clock unavailable");
    let breached = false;
    let seen = false;
    const endpoints = db
      .collection<Endpoint>("endpoints")
      .find({}, { projection: { tenantId: 1, status: 1 } });
    for await (const endpoint of endpoints) {
      const result = await checkEndpoint(db, endpoint, localTime, limits);
      console.log(JSON.stringify(result));
      seen = true;
      if (result.alerts.length) breached = true;
    }
    if (!seen) throw new Error("No endpoints");
    return breached ? 1 : 0;
  } finally {
    await client.close();
  }
}
try {
  process.exitCode = await check();
} catch {
  console.error(
    "SLO check unavailable. Check thresholds, replica set, migrations and endpoints.",
  );
  process.exitCode = 2;
}
