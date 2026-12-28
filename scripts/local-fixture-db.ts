import { randomUUID } from "node:crypto";
import { type Db, MongoClient } from "mongodb";

export function localReplicaUri(raw: string | undefined, name: string) {
  const match =
    /^mongodb:\/\/127\.0\.0\.1:([0-9]{1,5})\/\?replicaSet=([a-zA-Z0-9_-]+)(?:&directConnection=true)?$/.exec(
      raw ?? "",
    );
  const port = Number(match?.[1]);
  if (!match || port < 1024 || port > 65535) {
    throw new Error(
      `${name} must target a disposable replica set on 127.0.0.1 with an explicit port`,
    );
  }
  return `mongodb://127.0.0.1:${port}/?replicaSet=${match[2]}&directConnection=true`;
}

export async function withFixtureDb<T>(
  uri: string,
  prefix: "h_test" | "h_bench",
  use: (db: Db) => Promise<T>,
) {
  const client = new MongoClient(uri, {
    monitorCommands: prefix === "h_bench",
    serverSelectionTimeoutMS: 3000,
    readConcern: { level: "majority" },
    writeConcern: { w: "majority" },
  });
  const db = client.db(
    `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
  );
  let ownsDatabase = false;
  try {
    await db.createCollection("fixture_owner");
    ownsDatabase = true;
    return await use(db);
  } finally {
    try {
      if (ownsDatabase) await db.dropDatabase();
    } finally {
      await client.close();
    }
  }
}
