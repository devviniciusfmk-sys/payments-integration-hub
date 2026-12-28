import { lookup } from "node:dns/promises";
import { pathToFileURL } from "node:url";
import { readConfig } from "../src/config.ts";
import { createMongoClient } from "../src/db/client.ts";
import { workerMigrationsReady } from "../src/db/migrate.ts";
import { createReceiver } from "../src/simulators/receiver.ts";
import { receiverScriptFromEnv } from "../src/simulators/receiver-script.ts";
import { fixtureDocuments } from "./seed-abe.ts";

import {
  FixtureFailure,
  fixtureDiagnostic,
  listenFixture,
} from "./trace-fixture-errors.ts";

export function checkTarget(env: NodeJS.ProcessEnv) {
  if (
    env.NODE_ENV !== "test" ||
    env.HOST !== "127.0.0.1" ||
    env.MONGODB_URI !==
      "mongodb://127.0.0.1:27017/?replicaSet=rs0&directConnection=true" ||
    !/^hub_trace_[a-f0-9]{16}$/.test(env.MONGODB_DB ?? "") ||
    env.HUB_TELEMETRY_ENABLED !== "true" ||
    env.ALLOW_PRIVATE_DESTINATIONS !== "true" ||
    env.OTEL_EXPORTER_OTLP_ENDPOINT !== "http://127.0.0.1:4318"
  )
    throw new FixtureFailure("target");
}

export async function run(operation = process.argv[2]) {
  let stage: "DNS" | "configuration" | "database" = "DNS";
  try {
    checkTarget(process.env);
    const records = await lookup("localhost", { all: true });
    if (
      records[0]?.address !== "127.0.0.1" ||
      records.some(
        ({ address }) => address !== "127.0.0.1" && address !== "::1",
      )
    )
      throw new Error("Unexpected localhost resolution");
    stage = "configuration";
    const parsed = readConfig(process.env);
    if (!parsed.ok) throw new Error("Invalid test configuration");
    const { connection, endpoint } = fixtureDocuments(
      parsed.config,
      process.env,
    );
    if (operation === "receiver") {
      const { server } = createReceiver(
        process.env.FAKE_RECEIVER_SECRET!,
        receiverScriptFromEnv(process.env.FAKE_RECEIVER_SCRIPT),
      );
      await listenFixture(server, "127.0.0.1");
      return;
    }
    if (operation !== "seed") throw new FixtureFailure("operation");
    stage = "database";
    const client = createMongoClient(parsed.config.mongodbUri);
    try {
      await client.connect();
      const db = client.db(parsed.config.mongodbDb);
      const hello = await db.admin().command({ hello: 1 });
      if (
        hello.setName !== "rs0" ||
        !hello.isWritablePrimary ||
        !(await workerMigrationsReady(db, parsed.config.idempotencyTtlHours))
      )
        throw new Error("Fixture needs a migrated primary");
      endpoint.url = "http://localhost:8080/webhook";
      try {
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
      } catch (error) {
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          error.code === 11000
        )
          throw new FixtureFailure("duplicate");
        throw error;
      }
    } finally {
      await client.close();
    }
  } catch (error) {
    if (error instanceof FixtureFailure) throw error;
    throw new FixtureFailure(stage);
  }
}
if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  try {
    await run();
  } catch (error) {
    console.error(fixtureDiagnostic(error));
    process.exitCode = 1;
  }
}
