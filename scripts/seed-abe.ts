import { pathToFileURL } from "node:url";
import { type Config, chaosRefusal, readConfig } from "../src/config.ts";
import { createMongoClient } from "../src/db/client.ts";
import { workerMigrationsReady } from "../src/db/migrate.ts";
import { endpointEventTypes } from "../src/domain/catalog.ts";
import { encryptSecret } from "../src/worker/secrets.ts";

const tenantId = "demo-tenant";
const endpointId = "end_hubfixture00000001";

export function ensureFixtureTarget(env: NodeJS.ProcessEnv) {
  if (
    chaosRefusal(env) ||
    env.MONGODB_URI !== "mongodb://mongo:27017/?replicaSet=rs0" ||
    env.MONGODB_DB !== "hub_chaos"
  )
    throw new Error("Fixture target refused");
}

export function fixtureDocuments(
  keys: Pick<Config, "encryptionKeys" | "encryptionActiveKey">,
  env: NodeJS.ProcessEnv,
) {
  const encoded = (env.FAKE_RECEIVER_SECRET ?? "").replace(/^whsec_/, "");
  const raw = Buffer.from(encoded, "base64");
  try {
    if (
      raw.toString("base64") !== encoded ||
      raw.length < 32 ||
      raw.length > 128 ||
      Buffer.byteLength(env.STRIPE_FIXTURE_SECRET ?? "") < 32
    )
      throw new Error("Invalid fixture configuration");
    const now = new Date();
    return {
      connection: {
        _id: "con_hubfixture00000001",
        tenantId,
        provider: "stripe",
        status: "active",
        signing: { secretRef: "STRIPE_FIXTURE_SECRET", toleranceSec: 300 },
        createdAt: now,
      },
      endpoint: {
        _id: endpointId,
        tenantId,
        url: "http://fake-receiver:8080/webhook",
        status: "active",
        disabledReason: null,
        eventTypes: [...endpointEventTypes],
        version: 1,
        createdAt: now,
        updatedAt: now,
        secrets: [
          encryptSecret(keys, tenantId, endpointId, "fixture", raw, now),
        ],
      },
    };
  } finally {
    raw.fill(0);
  }
}

async function seed(env: NodeJS.ProcessEnv) {
  ensureFixtureTarget(env);
  const parsed = readConfig(env);
  if (!parsed.ok) throw new Error("Invalid fixture configuration");
  const { connection, endpoint } = fixtureDocuments(parsed.config, env);
  const client = createMongoClient(parsed.config.mongodbUri);
  try {
    await client.connect();
    const db = client.db(parsed.config.mongodbDb);
    if (!(await workerMigrationsReady(db)))
      throw new Error("Fixtures require current migrations");
    await client.withSession((session) =>
      session.withTransaction(async () => {
        await db
          .collection<typeof connection>("connections")
          .insertOne(connection, { session });
        await db
          .collection<typeof endpoint>("endpoints")
          .insertOne(endpoint, { session });
      }),
    );
  } finally {
    await client.close();
  }
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  try {
    await seed(process.env);
  } catch {
    console.error(
      "Fixture seed refused or failed; verify disposable target, migrations and fixture inputs.",
    );
    process.exitCode = 1;
  }
}
