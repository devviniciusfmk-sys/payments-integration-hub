import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Db } from "mongodb";
import * as collections from "../../migrations/0001-collections.ts";
import * as circuit from "../../migrations/0002-circuit-history.ts";
import * as reconciliation from "../../migrations/0003-discrepancy-open-key.ts";
import * as graphqlIndexes from "../../migrations/0400-graphql-indexes.ts";
import * as payments from "../../migrations/0500-by-payment-k.ts";
import * as traces from "../../migrations/0700-event-traces.ts";
import { createMongoClient } from "./client.ts";

export function migrationDecision(
  stored: string | undefined,
  checksum: string,
): "apply" | "nothing" | "mismatch" {
  if (stored === undefined) {
    return "apply";
  }
  if (stored === checksum) {
    return "nothing";
  }
  return "mismatch";
}

export function migrationChecksum(name = collections.migrationName): string {
  const path = fileURLToPath(
    new URL(`../../migrations/${name}.ts`, import.meta.url),
  );
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function mongoTarget(
  env: NodeJS.ProcessEnv,
): { uri: string; dbName: string } | { error: string } {
  if (env.MONGODB_URI === "") {
    return { error: "MONGODB_URI is missing or has no replicaSet" };
  }
  const uri = env.MONGODB_URI ?? "mongodb://rs0:27017/hub?replicaSet=rs0";
  const uriOk =
    uri.startsWith("mongodb+srv://") ||
    (uri.startsWith("mongodb://") && uri.includes("replicaSet="));
  if (!uriOk) {
    return { error: "MONGODB_URI is missing or has no replicaSet" };
  }
  if (env.MONGODB_DB === "") {
    return { error: "MONGODB_DB is invalid" };
  }
  const dbName = env.MONGODB_DB ?? "hub";
  if (!/^[a-z][a-z0-9_]{0,38}$/.test(dbName)) {
    return { error: "MONGODB_DB is invalid" };
  }
  return { uri, dbName };
}

const migrations = [
  collections,
  circuit,
  reconciliation,
  graphqlIndexes,
  payments,
  traces,
];

function ledger(db: Db) {
  return db.collection<{
    _id: number;
    checksum: string;
    name: string;
    appliedAt: Date;
  }>("_migrations");
}

async function receiptLifetime(db: Db) {
  const indexes = await db.collection("idempotency_keys").indexes();
  const ttl = indexes.find((index) => index.name === "ttl_idem");
  if (!ttl) throw new Error("Missing idempotency index");
  return Number(ttl.expireAfterSeconds);
}

export async function workerMigrationsReady(db: Db, hours?: number) {
  return (
    (await ledger(db).countDocuments({
      $or: migrations.map((m) => ({
        _id: m.migrationId,
        checksum: migrationChecksum(m.migrationName),
      })),
    })) === migrations.length &&
    (hours === undefined || (await receiptLifetime(db)) === hours * 3600)
  );
}

export async function reconciliationMigrationReady(db: Db) {
  return (
    (await ledger(db).findOne({
      _id: reconciliation.migrationId,
      checksum: migrationChecksum(reconciliation.migrationName),
    })) !== null
  );
}

export async function applyMigration(
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const target = mongoTarget(env);
  if ("error" in target) {
    console.error(target.error);
    return 1;
  }
  const hours = Number(env.IDEMPOTENCY_TTL_HOURS ?? 24);
  if (!Number.isInteger(hours) || hours < 1 || hours > 168) {
    console.error("IDEMPOTENCY_TTL_HOURS TTL out of range");
    return 1;
  }
  const client = createMongoClient(target.uri);
  try {
    await client.connect();
    const db = client.db(target.dbName);
    // Verify the entire ledger before writing even the first missing index.
    const pending: (typeof migrations)[number][] = [];
    for (const migration of migrations) {
      const { migrationId, migrationName } = migration;
      const checksum = migrationChecksum(migrationName);
      const stored = await ledger(db).findOne({ _id: migrationId });
      const decision = migrationDecision(stored?.checksum, checksum);
      if (decision === "nothing") continue;
      if (decision === "mismatch") {
        console.error(`checksum mismatch ${migrationName.slice(0, 4)}`);
        return 1;
      }
      pending.push(migration);
    }
    for (const migration of pending) {
      const { migrationId, migrationName } = migration;
      const checksum = migrationChecksum(migrationName);
      await migration.up(db);
      await ledger(db).updateOne(
        { _id: migrationId, checksum },
        { $setOnInsert: { name: migrationName, appliedAt: new Date() } },
        { upsert: true },
      );
      console.log(`applied ${migrationName.slice(0, 4)}`);
    }
    // Keep the original migration immutable when operators change the receipt lifetime.
    const seconds = hours * 3600;
    if ((await receiptLifetime(db)) !== seconds) {
      await db.command({
        collMod: "idempotency_keys",
        index: { name: "ttl_idem", expireAfterSeconds: seconds },
      });
      console.log("updated ttl_idem");
    } else if (!pending.length) console.log("nothing to apply");
    return 0;
  } finally {
    await client.close();
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === process.argv[1];
if (invokedDirectly) {
  try {
    process.exitCode = await applyMigration();
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !/^TTL proibido em [a-z_]+$/.test(error.message)
    )
      throw error;
    console.error(
      error.message.replace("TTL proibido em ", "TTL is forbidden on "),
    );
    process.exitCode = 1;
  }
}
