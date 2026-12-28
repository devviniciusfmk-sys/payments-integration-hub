import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Long, ObjectId } from "mongodb";
import { Webhook } from "standardwebhooks";
import { collectionValidators, up } from "../../migrations/0001-collections.ts";
import { createMongoClient } from "../../src/db/client.ts";
import {
  applyMigration,
  migrationChecksum,
  workerMigrationsReady,
} from "../../src/db/migrate.ts";
import { workOnce } from "../../src/worker/process.ts";
import {
  circuitHistory,
  claim,
  dueFilter,
  finish,
} from "../../src/worker/queue.ts";
import { rotateKeys } from "../../src/worker/rotate.ts";
import { type Endpoint, encryptSecret } from "../../src/worker/secrets.ts";

test("Mongo worker contract", async (t) => {
  const uri = process.env.WORKER_TEST_URI;
  assert(
    uri && /^mongodb:\/\/(?:127\.0\.0\.1|localhost|rs0):[0-9]+\//.test(uri),
    "Set WORKER_TEST_URI to a local replica set",
  );
  const client = createMongoClient(uri);
  const db = client.db();
  if (await db.listCollections({}, { nameOnly: true }).hasNext()) {
    await client.close();
    throw new Error("A dedicated empty database is required");
  }
  const jobs = db.collection("deliveries"),
    attempts = db.collection("delivery_attempts");
  const endpoints = db.collection<Endpoint>("endpoints");
  const id = "end_1234567890abcdef",
    tenant = "demo",
    now = new Date(),
    eventId = new ObjectId();
  const secret = randomBytes(32);
  const expected = new Webhook(`whsec_${secret.toString("base64")}`);
  let status = 500;
  let requests = 0;
  let stallBody = false;
  const received: string[] = [];
  const server = createServer(async (req, res) => {
    requests++;
    let body = "";
    for await (const chunk of req) body += chunk;
    try {
      const message = expected.verify(
        body,
        req.headers as Record<string, string>,
      ) as { data: { amountMinor: string } };
      assert.equal(message.data.amountMinor, "9007199254740993");
      received.push(String(req.headers["webhook-id"]));
      if (stallBody) {
        res.writeHead(status, { "retry-after": "7", "content-length": "20" });
        res.write("abc");
        return;
      }
      res.writeHead(status, { "retry-after": "0" });
      res.end(status === 500 ? "receiver unavailable" : "");
    } catch {
      res.writeHead(400);
      res.end();
    }
  });
  server.listen(0, "localhost");
  await once(server, "listening");
  const cfg = {
    leaseMs: 30000,
    maxAttempts: 3,
    backoffBaseMs: 100,
    backoffMaxMs: 1000,
    deliveryTimeoutMs: 1000,
    allowPrivateDestinations: true,
    encryptionActiveKey: "v1",
    encryptionKeys: { v1: randomBytes(32), v2: randomBytes(32) },
  };
  function fixture() {
    return {
      _id: new ObjectId(),
      tenantId: tenant,
      eventId,
      endpointId: id,
      status: "PENDING",
      attemptCount: 0,
      nextAttemptAt: now,
      lockedBy: null,
      lockedUntil: null,
      leaseToken: 0,
      kind: "replay",
      replayOf: new ObjectId(),
      lastError: null,
      createdAt: now,
      updatedAt: now,
    };
  }
  try {
    await t.test(
      "upgrading a 0001 database installs worker and GraphQL indexes idempotently",
      async () => {
        await up(db);
        const ledger = db.collection<{
          _id: number;
          name: string;
          checksum: string;
          appliedAt: Date;
        }>("_migrations");
        const first = {
          _id: 1,
          name: "0001-collections",
          checksum: migrationChecksum(),
          appliedAt: now,
        };
        await ledger.insertOne(first);
        assert.equal(await workerMigrationsReady(db), false);
        const target = new URL(uri);
        target.searchParams.set("replicaSet", "rs0");
        const env = { MONGODB_URI: target.href, MONGODB_DB: db.databaseName };
        assert.equal(await applyMigration(env), 0);
        assert.equal(await workerMigrationsReady(db), true);
        const applied = await ledger.find().sort({ _id: 1 }).toArray();
        assert.deepEqual(
          applied.map((entry) => entry._id),
          [1, 2, 3, 400, 500, 700],
        );
        assert.deepEqual(applied[0], first);
        assert.equal(await workerMigrationsReady(db, 48), false);
        for (const hours of [48, 48, 24]) {
          assert.equal(
            await applyMigration({
              ...env,
              IDEMPOTENCY_TTL_HOURS: String(hours),
            }),
            0,
          );
          assert.equal(await workerMigrationsReady(db, hours), true);
        }
        assert.equal(await applyMigration(env), 0);
        assert.deepEqual(
          await ledger.find().sort({ _id: 1 }).toArray(),
          applied,
        );
        for (const { _id, checksum } of applied) {
          await ledger.updateOne({ _id }, { $set: { checksum: "changed" } });
          assert.equal(await workerMigrationsReady(db), false);
          assert.equal(await applyMigration(env), 1);
          await ledger.updateOne({ _id }, { $set: { checksum } });
        }
        assert.equal(await workerMigrationsReady(db), true);
      },
    );
    await endpoints.insertOne({
      ...{
        createdAt: now,
        updatedAt: now,
        disabledReason: null,
        eventTypes: ["payment.authorized"],
      },
      _id: id,
      tenantId: tenant,
      url: `http://localhost:${(server.address() as AddressInfo).port}`,
      status: "active",
      version: 1,
      secrets: [encryptSecret(cfg, tenant, id, "active", secret)],
    });
    await db.collection("events").insertOne({
      _id: eventId,
      tenantId: tenant,
      connectionId: "con_1234567890abcdef",
      provider: "stripe",
      externalId: "demo",
      type: "payment.authorized",
      providerType: "demo",
      typeRank: 10,
      occurredAt: now,
      receivedAt: now,
      paymentRef: "demo",
      data: {
        amountMinor: Long.fromString("9007199254740993"),
        currency: "USD",
      },
      rawPayloadId: new ObjectId(),
    });
    await t.test(
      "expired lease can be reclaimed and stale owner cannot complete",
      async () => {
        await jobs.insertOne(fixture());
        const a = await claim(db, "a", 30000);
        assert(a);
        await jobs.updateOne(
          { _id: a._id },
          { $set: { lockedUntil: new Date(0) } },
        );
        const b = await claim(db, "b", 30000);
        assert(b);
        assert.equal(b.leaseToken, a.leaseToken + 1);
        assert.equal(
          await finish(
            db,
            a,
            cfg,
            { kind: "reply", reply: { outcome: "success", httpStatus: 204 } },
            now,
          ),
          false,
        );
        assert.equal(await attempts.countDocuments(), 0);
        assert.equal(
          await finish(
            db,
            b,
            cfg,
            { kind: "reply", reply: { outcome: "success", httpStatus: 204 } },
            now,
          ),
          true,
        );
      },
    );
    await t.test(
      "master key rotation resumes idempotently; retries keep the signed ID",
      async () => {
        cfg.encryptionActiveKey = "v2";
        assert.deepEqual(await rotateKeys(db, cfg), {
          changed: 1,
          remaining: 0,
        });
        assert.deepEqual(await rotateKeys(db, cfg), {
          changed: 0,
          remaining: 0,
        });
        const row = fixture();
        await jobs.insertOne(row);
        await workOnce(db, "w", cfg);
        assert.equal((await jobs.findOne({ _id: row._id }))?.status, "PENDING");
        assert.equal(
          (await attempts.findOne({ deliveryId: row._id }))?.responseSnippet,
          "receiver unavailable",
        );
        status = 204;
        await workOnce(db, "w", cfg);
        assert.equal(
          (await jobs.findOne({ _id: row._id }))?.status,
          "SUCCEEDED",
        );
        assert.deepEqual(
          received,
          Array(2).fill(`msg_${row._id.toHexString()}`),
        );
        assert.equal(await attempts.countDocuments({ deliveryId: row._id }), 2);
      },
    );
    await t.test(
      "missing master key defers without an attempt, then a restored key delivers",
      async () => {
        const row = fixture();
        await jobs.insertOne(row);
        const hits = requests;
        const state = await workOnce(db, "w", {
          ...cfg,
          encryptionKeys: { v1: cfg.encryptionKeys.v1 },
        });
        assert.equal(state, "signing_unavailable");
        const saved = await jobs.findOne({ _id: row._id });
        assert.equal(saved?.status, "PENDING");
        assert.equal(saved.attemptCount, 0);
        assert.equal(saved.lockedBy, null);
        assert.equal(saved.lockedUntil, null);
        assert(saved.nextAttemptAt > new Date());
        assert.equal(requests, hits);
        assert.equal(await attempts.countDocuments({ deliveryId: row._id }), 0);
        await jobs.updateOne(
          { _id: row._id },
          { $set: { nextAttemptAt: now } },
        );
        assert.equal(await workOnce(db, "w", cfg), "completed");
        assert.equal(
          (await jobs.findOne({ _id: row._id }))?.status,
          "SUCCEEDED",
        );
        assert.equal(requests, hits + 1);
        assert.equal(await attempts.countDocuments({ deliveryId: row._id }), 1);
      },
    );
    await t.test("eight consumers claim 200 distinct jobs once", async () => {
      const rows = Array.from({ length: 200 }, fixture);
      await jobs.insertMany(rows);
      const claims = await Promise.all(
        Array.from({ length: 8 }, async (_, i) => {
          const ids = [];
          for (;;) {
            const job = await claim(db, String(i), 300000);
            if (!job) return ids;
            ids.push(job._id.toHexString());
          }
        }),
      );
      assert.equal(claims.flat().length, 200);
      assert.equal(new Set(claims.flat()).size, 200);
      await jobs.deleteMany({ _id: { $in: rows.map((r) => r._id) } });
    });
    await t.test("queue plans use the partial indexes", async () => {
      const cutoff = new Date();
      const future = new Date(cutoff.getTime() + 600000);
      for (const [state, field, index] of [
        ["PENDING", "nextAttemptAt", "queue_due"],
        ["IN_FLIGHT", "lockedUntil", "queue_expired"],
      ] as const) {
        const rows = Array.from({ length: 128 }, () => ({
          ...fixture(),
          status: state,
          [field]: future,
        }));
        await jobs.insertMany(rows);
        const due = { ...rows[0], _id: new ObjectId(), [field]: new Date(0) };
        for (const expected of [0, 1]) {
          if (expected) await jobs.insertOne(due);
          const plan = await jobs
            .find(dueFilter(state, field, cutoff))
            .sort({ [field]: 1 })
            .limit(1)
            .hint({ status: 1, [field]: 1 })
            .explain("executionStats");
          const winning = JSON.stringify(plan.queryPlanner.winningPlan);
          assert(winning.includes(index));
          assert.doesNotMatch(winning, /COLLSCAN|"stage":"SORT"/);
          const { nReturned, totalKeysExamined, totalDocsExamined } =
            plan.executionStats;
          assert.equal(nReturned, expected);
          assert(totalKeysExamined <= 2 && totalDocsExamined <= 1);
          t.diagnostic(
            JSON.stringify({
              index,
              nReturned,
              totalKeysExamined,
              totalDocsExamined,
            }),
          );
        }
        await jobs.deleteMany({
          _id: { $in: [...rows.map((r) => r._id), due._id] },
        });
      }
    });
    await t.test(
      "tenant status and endpoint history use their indexes",
      async () => {
        const plans = [
          await jobs
            .find({ tenantId: tenant, status: "SUCCEEDED" })
            .sort({ updatedAt: -1, _id: -1 })
            .explain(),
          await attempts
            .find({
              tenantId: tenant,
              endpointId: id,
              startedAt: { $gte: new Date(Date.now() - 900000) },
            })
            .sort({ startedAt: -1 })
            .explain(),
        ];
        for (const plan of plans) {
          const winning = JSON.stringify(plan.queryPlanner.winningPlan);
          assert.match(winning, /IXSCAN/);
          assert.doesNotMatch(winning, /COLLSCAN/);
        }
      },
    );
    await t.test(
      "the last five completed attempts use the finishedAt and _id index out of 3000 records",
      async () => {
        const endpointId = "end_circuit1234567890";
        const history = Array.from({ length: 3000 }, (_, i) => {
          const startedAt = new Date(now.getTime() - 6000 - i);
          const finishedAt = new Date(now.getTime() + Math.min(i, 2900));
          const outcome = i >= 2906 ? "circuit_open" : "http_error";
          return {
            _id: new ObjectId(),
            tenantId: tenant,
            endpointId,
            deliveryId: new ObjectId(),
            attemptNo: 1,
            outcome,
            httpStatus: outcome === "http_error" ? 503 : null,
            responseSnippet: "",
            startedAt,
            finishedAt,
            durationMs: finishedAt.getTime() - startedAt.getTime(),
          };
        });
        await attempts.insertMany([...history].reverse());
        const query = () =>
          circuitHistory(db, { tenantId: tenant, endpointId });
        const results = await query().toArray();
        assert.deepEqual(
          results.map((r) => r._id),
          history
            .slice(2901, 2906)
            .reverse()
            .map((r) => r._id),
        );
        const { queryPlanner, executionStats } =
          await query().explain("executionStats");
        const winning = JSON.stringify(queryPlanner.winningPlan);
        assert.match(winning, /by_endpoint_finished/);
        assert.doesNotMatch(winning, /COLLSCAN|"stage":"SORT"/);
        const { nReturned, totalDocsExamined, totalKeysExamined } =
          executionStats;
        t.diagnostic(
          JSON.stringify({
            index: "by_endpoint_finished",
            seeded: history.length,
            nReturned,
            totalDocsExamined,
            totalKeysExamined,
          }),
        );
        assert.equal(nReturned, 5);
        assert.equal(totalDocsExamined, 5);
        assert.equal(totalKeysExamined, 5);
        await attempts.deleteMany({ tenantId: tenant, endpointId });
      },
    );
    await t.test(
      "five failures open the circuit without consuming another attempt",
      async () => {
        status = 500;
        // Each delivery can independently reach its retry budget.
        for (let i = 0; i < 2; i++) await jobs.insertOne(fixture());
        for (let i = 0; i < 5; i++) await workOnce(db, "w", cfg);
        const hits = received.length;
        await workOnce(db, "w", cfg);
        assert.equal(received.length, hits);
        const deferred = await attempts.findOne({ outcome: "circuit_open" });
        assert(deferred);
        assert.equal(
          (await jobs.findOne({ _id: deferred.deliveryId }))?.attemptCount,
          2,
        );
      },
    );
    await t.test(
      "999 from the local receiver records a null status through the retry limit",
      async () => {
        await attempts.deleteMany({});
        status = 999;
        const row = fixture();
        await jobs.insertOne(row);
        const hits = received.length;
        const limits = { ...cfg, maxAttempts: 2, backoffMaxMs: 0 };
        for (const [index, state] of ["PENDING", "DEAD"].entries()) {
          assert.equal(await workOnce(db, "w", limits), "completed");
          const saved = await jobs.findOne({ _id: row._id });
          assert.equal(saved?.status, state);
          assert.equal(saved.attemptCount, index + 1);
          assert.equal(saved.lastError.kind, "network");
          assert.equal(saved.lastError.httpStatus, null);
          const history = await attempts.findOne({
            deliveryId: row._id,
            attemptNo: index + 1,
          });
          assert.equal(history?.outcome, "network");
          assert.equal(history.httpStatus, null);
        }
        assert.deepEqual(
          received.slice(hits),
          Array(2).fill(`msg_${row._id.toHexString()}`),
        );
        assert.equal(await attempts.countDocuments({ deliveryId: row._id }), 2);
      },
    );
    await t.test(
      "M6: releasing a lease and handling 410 preserve the DEAD document and its timestamp",
      async () => {
        await attempts.deleteMany({});
        const dead = fixture();
        await jobs.insertOne(dead);
        const oldLease = await claim(db, "w", cfg.leaseMs);
        assert(oldLease);
        assert(oldLease._id.equals(dead._id));
        assert.equal(
          await finish(
            db,
            oldLease,
            cfg,
            {
              kind: "reply",
              reply: { outcome: "http_error", httpStatus: 400 },
            },
            now,
          ),
          true,
        );
        const atDeath = await jobs.findOne({ _id: dead._id });
        assert.equal(atDeath?.status, "DEAD");
        assert(atDeath.updatedAt instanceof Date);
        // A late completion still carries the original owner and token.
        assert.equal(
          await finish(db, oldLease, cfg, { kind: "disabled" }, now),
          false,
        );

        const active = fixture();
        await jobs.insertOne(active);
        const lease = await claim(db, "w", cfg.leaseMs);
        assert(lease);
        assert(lease._id.equals(active._id));
        assert.equal(
          await finish(
            db,
            lease,
            cfg,
            { kind: "reply", reply: { outcome: "success", httpStatus: 204 } },
            now,
          ),
          true,
        );
        assert.equal((await jobs.findOne({ _id: active._id }))?.lockedBy, null);
        assert.deepEqual(await jobs.findOne({ _id: dead._id }), atDeath);

        const outstanding = fixture();
        await jobs.insertOne(outstanding);
        assert(
          (await claim(db, "other", cfg.leaseMs))?._id.equals(outstanding._id),
        );
        const gone = fixture();
        await jobs.insertMany([gone, fixture()]);
        status = 410;
        assert.equal(await workOnce(db, "w", cfg), "completed");
        assert.equal(
          (await endpoints.findOne({ _id: id }))?.status,
          "disabled",
        );
        assert.equal(
          (await jobs.findOne({ _id: outstanding._id }))?.status,
          "CANCELLED",
        );
        assert.equal(
          await jobs.countDocuments({
            status: { $in: ["PENDING", "IN_FLIGHT"] },
          }),
          0,
        );
        assert.deepEqual(await jobs.findOne({ _id: dead._id }), atDeath);
      },
    );
    await t.test(
      "stalled bodies preserve a single success, Retry-After and endpoint cancellation",
      async () => {
        await endpoints.updateOne({ _id: id }, { $set: { status: "active" } });
        await attempts.deleteMany({});
        stallBody = true;
        const config = { ...cfg, backoffMaxMs: 10000, deliveryTimeoutMs: 250 };
        for (const [code, state] of [
          [200, "SUCCEEDED"],
          [429, "PENDING"],
          [410, "CANCELLED"],
        ] as const) {
          status = code;
          const row = fixture();
          await jobs.insertOne(row);
          const before = requests;
          assert.equal(await workOnce(db, "w", config), "completed");
          const saved = await jobs.findOne({ _id: row._id });
          assert.equal(saved?.status, state);
          assert.equal(saved.attemptCount, 1);
          assert.equal(
            await attempts.countDocuments({ deliveryId: row._id }),
            1,
          );
          const entry = await attempts.findOne({ deliveryId: row._id });
          assert.equal(entry?.httpStatus, code);
          assert.equal(entry.responseSnippet, "abc");
          if (code === 429)
            assert.equal(
              saved.nextAttemptAt.getTime() - entry.finishedAt.getTime(),
              7000,
            );
          if (code === 410)
            assert.equal(
              (await endpoints.findOne({ _id: id }))?.status,
              "disabled",
            );
          assert.equal(await workOnce(db, "w", config), "idle");
          assert.equal(requests, before + 1);
        }
      },
    );
    await t.test(
      "a fast endpoint progresses under load and SIGTERM drains admitted leases before restart",
      async (t) => {
        const dir = await mkdtemp(join(tmpdir(), "hub-pool-"));
        const auth = join(dir, "auth.json");
        const live = [0, 0],
          peak = [0, 0];
        let peakTotal = 0;
        const hits = new Set<string>();
        let duplicates = 0;
        const releaseFast = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const receivers = [0, 1].map((index) =>
          createServer(async (req, res) => {
            const message = String(req.headers["webhook-id"]);
            if (hits.has(message)) duplicates++;
            hits.add(message);
            live[index]++;
            peak[index] = Math.max(peak[index], live[index]);
            peakTotal = Math.max(peakTotal, live[0] + live[1]);
            if (index === 0) {
              await sleep(400);
              await release.promise;
            } else await releaseFast.promise;
            res.writeHead(204).end();
            live[index]--;
          }),
        );
        async function until(condition: () => Promise<boolean>) {
          const deadline = Date.now() + 10000;
          while (!(await condition())) {
            assert(Date.now() < deadline, "worker condition timed out");
            await sleep(15);
          }
        }
        const env = {
          NODE_ENV: "test",
          MONGODB_URI: uri,
          MONGODB_DB: db.databaseName,
          ENCRYPTION_KEYS: `v2:${cfg.encryptionKeys.v2.toString("base64")}`,
          ENCRYPTION_ACTIVE_KEY: "v2",
          AUTH_TOKENS_FILE: auth,
          WORKER_CONCURRENCY: "3",
          WORKER_ENDPOINT_CONCURRENCY: "2",
          ALLOW_PRIVATE_DESTINATIONS: "true",
        };
        function launch() {
          const child = spawn(process.execPath, ["src/worker/main.ts"], {
            env,
            stdio: "inherit",
          });
          const exited = once(child, "exit");
          return { child, exited };
        }
        let worker: ReturnType<typeof launch> | undefined;
        const endpointIds = ["end_0000000000000001", "end_0000000000000002"];
        const rows = Array.from({ length: 14 }, (_, i) => ({
          ...fixture(),
          endpointId: endpointIds[i < 12 ? 0 : 1],
        }));
        const owned = { _id: { $in: rows.map((row) => row._id) } };
        try {
          await writeFile(
            auth,
            JSON.stringify({
              ["a".repeat(64)]: { tenantId: tenant, role: "operator" },
            }),
          );
          for (const [i, receiver] of receivers.entries()) {
            receiver.listen(0, "localhost");
            await once(receiver, "listening");
            const endpointId = endpointIds[i];
            const template = await endpoints.findOne({ _id: id });
            assert(template);
            await endpoints.insertOne({
              ...template,
              _id: endpointId,
              status: "active",
              url: `http://localhost:${(receiver.address() as AddressInfo).port}`,
              secrets: [
                encryptSecret(cfg, tenant, endpointId, "active", secret),
              ],
            });
          }
          await jobs.insertMany(rows.slice(0, 12));
          worker = launch();
          await until(async () => live[0] === 2);
          await jobs.insertMany(rows.slice(12));
          await until(async () => live[1] === 1);
          await sleep(100);
          assert.equal(
            await jobs.countDocuments({ ...owned, status: "IN_FLIGHT" }),
            3,
          );
          assert.equal(
            await jobs.countDocuments({
              ...owned,
              status: "PENDING",
              leaseToken: 0,
            }),
            11,
          );
          releaseFast.resolve();
          await until(
            async () =>
              (await jobs.countDocuments({
                ...owned,
                endpointId: endpointIds[1],
                status: "SUCCEEDED",
              })) === 2,
          );
          assert.equal(
            await jobs.countDocuments({ ...owned, status: "IN_FLIGHT" }),
            2,
          );
          assert.equal(
            await jobs.countDocuments({
              ...owned,
              status: "PENDING",
              leaseToken: 0,
            }),
            10,
          );
          assert(worker.child.kill("SIGTERM"));
          await sleep(450);
          assert.equal(worker.child.exitCode, null);
          release.resolve();
          assert.deepEqual(await worker.exited, [0, null]);
          assert.equal(
            await jobs.countDocuments({ ...owned, status: "SUCCEEDED" }),
            4,
          );
          assert.equal(
            await jobs.countDocuments({ ...owned, status: "IN_FLIGHT" }),
            0,
          );
          worker = launch();
          await until(
            async () =>
              (await jobs.countDocuments({ ...owned, status: "SUCCEEDED" })) ===
              rows.length,
          );
          worker.child.kill("SIGTERM");
          assert.deepEqual(await worker.exited, [0, null]);
          assert.equal(duplicates, 0);
          assert.equal(hits.size, rows.length);
          assert.deepEqual(peak, [2, 1]);
          assert.equal(peakTotal, 3);
          t.diagnostic(
            JSON.stringify({
              peak,
              peakTotal,
              delivered: hits.size,
              duplicates,
              pendingAtDrain: 10,
            }),
          );
        } finally {
          releaseFast.resolve();
          release.resolve();
          if (
            worker &&
            worker.child.exitCode === null &&
            worker.child.signalCode === null
          ) {
            worker.child.kill("SIGTERM");
            await worker.exited;
          }
          for (const receiver of receivers)
            if (receiver.listening)
              await new Promise<void>((resolve) =>
                receiver.close(() => resolve()),
              );
          await rm(auth, { force: true });
          await rm(dir, { recursive: true });
        }
      },
    );
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    try {
      const owned = new Set([
        ...Object.keys(collectionValidators),
        "_migrations",
      ]);
      for (const { name } of await db
        .listCollections({}, { nameOnly: true })
        .toArray()) {
        if (owned.has(name)) await db.collection(name).drop();
      }
    } finally {
      await client.close();
    }
  }
});
