import assert from "node:assert/strict";
import test from "node:test";
import { up as initMongo } from "../../migrations/0001-collections.ts";
import { up as initWorker } from "../../migrations/0002-circuit-history.ts";
import {
  benchScope,
  endpointCount,
  withWebhookFixture,
} from "../../scripts/bench/webhooks.ts";
import { demoMongoUri } from "../../scripts/demo-mongo-socket.ts";
import {
  localReplicaUri,
  withFixtureDb,
} from "../../scripts/local-fixture-db.ts";
import { workOnce } from "../../src/worker/process.ts";

test("signed webhook queues an original per endpoint and B delivers each one exactly once", async () => {
  const socket = process.env.H_TEST_MONGO_SOCKET;
  const uri = socket
    ? demoMongoUri(socket)
    : localReplicaUri(process.env.H_TEST_MONGO_URI, "H_TEST_MONGO_URI");
  await withFixtureDb(uri, "h_test", async (db) => {
    await initMongo(db);
    await initWorker(db);
    await withWebhookFixture(db, async ({ post, deliveries, workerConfig }) => {
      assert.equal((await post(1)).status, "accepted");
      assert.equal((await post(1)).status, "duplicate");
      const { tenantId } = benchScope;
      const queue = db.collection("deliveries");
      assert.equal(
        await db.collection("events").countDocuments({ tenantId }),
        1,
      );
      assert.equal(
        await queue.countDocuments({
          tenantId,
          status: "PENDING",
          kind: "original",
        }),
        endpointCount,
      );
      for (let i = 0; i < endpointCount; i++) {
        assert.equal(
          await workOnce(db, "functional-test", workerConfig),
          "completed",
        );
      }
      assert.equal(await workOnce(db, "functional-test", workerConfig), "idle");
      assert.equal(deliveries.size, endpointCount);
      assert.equal(
        await queue.countDocuments({
          tenantId,
          status: "SUCCEEDED",
          attemptCount: 1,
        }),
        endpointCount,
      );
      assert.equal(
        await db
          .collection("delivery_attempts")
          .countDocuments({ tenantId, outcome: "success" }),
        endpointCount,
      );
    });
  });
});
