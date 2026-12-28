import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { encodeGlobalID } from "@pothos/plugin-relay";
import { type Db, MongoClient, type ObjectId } from "mongodb";
import {
  afterAll,
  afterEach,
  beforeAll,
  expect,
  suite,
  test,
  vi,
} from "vitest";
import { applyMigration } from "../src/db/migrate.ts";
import { endpointKey } from "../src/graphql/endpoints.ts";
import { workOnce } from "../src/worker/process.ts";
import { type Endpoint, signedHeaders } from "../src/worker/secrets.ts";
import { graphqlApp } from "./helpers/graphql.ts";
import {
  deliveryRow,
  endpointA,
  endpointB,
  endpointRow,
  eventRow,
} from "./helpers/graphql-rows.ts";

const uri = process.env.GRAPHQL_TEST_MONGO_URI;
const tenant = "tenant-a";
const keys = {
  encryptionKeys: { v1: randomBytes(32) },
  encryptionActiveKey: "v1",
  allowPrivateDestinations: true,
};
const endpoint = encodeGlobalID("Endpoint", endpointA);
const create =
  "mutation($url:String!,$key:String!){createEndpoint(url:$url,eventTypes:[PAYMENT_AUTHORIZED],idempotencyKey:$key){__typename ...on EndpointSecret{endpointId secret} ...on InvalidEndpointUrl{reason}}}";
const retry =
  "mutation($id:ID!,$key:String!){retryDelivery(deliveryId:$id,idempotencyKey:$key){__typename ...on DeliveryRetried{deliveryId} ...on DeliveryNotRetryable{status}}}";
const replay =
  "mutation($filter:ReplayFilter!,$key:String!,$dry:Boolean!){replayEvents(filter:$filter,dryRun:$dry,idempotencyKey:$key){__typename ...on ReplayResult{count dryRun} ...on ReplayTooLarge{count max}}}";
const rotate =
  "mutation($id:ID!,$key:String!){rotateEndpointSecret(endpointId:$id,idempotencyKey:$key){__typename ...on EndpointSecret{endpointId secret}}}";
const key = () => randomBytes(16).toString("hex");
let client: MongoClient;
const databases: Db[] = [];
const apps: ReturnType<typeof graphqlApp>["app"][] = [];
async function setup() {
  const db = client.db("g_test_" + key().slice(0, 16));
  databases.push(db);
  expect(
    await applyMigration({ MONGODB_URI: uri, MONGODB_DB: db.databaseName }),
  ).toBe(0);
  const server = graphqlApp(db, keys);
  apps.push(server.app);
  return { db, ...server };
}

async function cli(db: Db) {
  const child = spawn("npm", ["run", "--silent", "slo:check"], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      MONGODB_URI: uri,
      MONGODB_DB: db.databaseName,
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  let out = "";
  child.stdout.on("data", (chunk) => {
    out += chunk;
  });
  const [code] = await once(child, "close");
  return { code, metrics: JSON.parse(out.trim()) };
}

suite.skipIf(!uri)("GraphQL operations on a disposable replica set", () => {
  beforeAll(async () => {
    if (
      !uri ||
      !/^mongodb:\/\/127\.0\.0\.1:\d{1,5}\/\?replicaSet=rs0&directConnection=true$/.test(
        uri,
      )
    )
      throw new Error("Disposable loopback rs0 required");
    client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    expect(await client.db("admin").command({ hello: 1 })).toMatchObject({
      setName: "rs0",
      isWritablePrimary: true,
    });
  });
  afterEach(async () => {
    for (const app of apps.splice(0)) await app.close();
    for (const db of databases.splice(0)) await db.dropDatabase();
  }, 15000);
  afterAll(async () => {
    await client?.close();
  });

  test("concurrent creation and rotation disclose each signing key only once", async () => {
    const { post, db, otherTenant } = await setup();
    const input = { url: "http://localhost:8080/demo", key: key() };
    const replies = await Promise.all(
      Array.from(
        { length: 5 },
        async () => (await post(create, input)).json().data.createEndpoint,
      ),
    );
    expect(new Set(replies.map((r) => r.endpointId)).size).toBe(1);
    expect(replies.filter((r) => r.secret).length).toBe(1);
    expect(await db.collection("endpoints").countDocuments()).toBe(1);
    expect(
      (await post(create, { ...input, url: input.url + "/other" })).json().data
        .createEndpoint.__typename,
    ).toBe("IdempotencyKeyConflict");
    const args = { id: replies[0].endpointId, key: key() };
    expect(
      (await post(rotate, args, otherTenant)).json().data.rotateEndpointSecret
        .__typename,
    ).toBe("EndpointNotFound");
    const result = (await post(rotate, args)).json().data.rotateEndpointSecret;
    expect(Boolean(result.secret?.startsWith("whsec_"))).toBe(true);
    expect(
      (await post(rotate, args)).json().data.rotateEndpointSecret.secret,
    ).toBeNull();
    expect(
      (await post(rotate, { ...args, key: key() })).json().data
        .rotateEndpointSecret.__typename,
    ).toBe("RotationInProgress");
    const saved = await db
      .collection<Endpoint>("endpoints")
      .findOne({ tenantId: tenant });
    if (!saved) throw new Error("Missing endpoint");
    expect(
      signedHeaders(keys, saved, "msg_demo", "{}", new Date())[
        "webhook-signature"
      ].split(" ").length,
    ).toBe(2);
    expect(
      JSON.stringify([
        saved,
        await db.collection("idempotency_keys").find().toArray(),
      ]).includes("whsec_"),
    ).toBe(false);
  }, 20000);

  test("M6 pause and resume leave DEAD untouched, retry preserves the original ID and lease history", async () => {
    const { db, post, otherTenant } = await setup();
    const now = new Date(Date.now() - 60000);
    const event = eventRow(now);
    const job = {
      ...deliveryRow(event, "DEAD"),
      leaseToken: 10,
      attemptCount: 8,
    };
    await db
      .collection<{ _id: string }>("endpoints")
      .insertOne(endpointRow(endpointA, tenant, now));
    const jobs = db.collection("deliveries");
    await jobs.insertOne(job);
    const change = async (op: string, auth?: string) =>
      (
        await post(
          "mutation($id:ID!){" + op + "(endpointId:$id){__typename}}",
          { id: endpoint },
          auth,
        )
      ).json().data[op].__typename;
    expect(await change("pauseEndpoint", otherTenant)).toBe("EndpointNotFound");
    expect(await change("pauseEndpoint")).toBe("EndpointChanged");
    expect(await change("pauseEndpoint")).toBe("InvalidTransition");
    expect(await jobs.findOne({ _id: job._id })).toEqual(job);
    expect(await change("resumeEndpoint")).toBe("EndpointChanged");
    expect(await jobs.findOne({ _id: job._id })).toEqual(job);
    const params = {
      id: encodeGlobalID("Delivery", String(job._id)),
      key: key(),
    };
    expect(
      (await post(retry, params, otherTenant)).json().data.retryDelivery
        .__typename,
    ).toBe("DeliveryNotFound");
    for (let i = 0; i < 2; i++)
      expect(
        (await post(retry, params)).json().data.retryDelivery.deliveryId,
      ).toBe(params.id);
    expect(
      (await post(retry, { ...params, key: key() })).json().data.retryDelivery
        .status,
    ).toBe("PENDING");
    expect(await jobs.findOne({ _id: job._id })).toMatchObject({
      status: "PENDING",
      attemptCount: 0,
      leaseToken: 10,
    });
    expect(await jobs.countDocuments()).toBe(1);
  }, 15000);

  test("replay previews original deliveries, deduplicates requests and never copies another tenant", async () => {
    const { db, post, otherTenant } = await setup();
    const now = new Date();
    const event = eventRow(now);
    const job = deliveryRow(event);
    await db
      .collection<{ _id: string }>("endpoints")
      .insertOne(endpointRow(endpointA, tenant, now));
    await db.collection("events").insertOne(event);
    const jobs = db.collection("deliveries");
    await jobs.insertOne(job);
    const filter = {
      eventIds: [encodeGlobalID("PaymentEvent", String(event._id))],
    };
    const preview = { filter, dry: true, key: key() };
    expect((await post(replay, preview)).json().data.replayEvents.count).toBe(
      1,
    );
    expect(
      (await post(replay, preview, otherTenant)).json().data.replayEvents.count,
    ).toBe(0);
    expect(await jobs.countDocuments()).toBe(1);
    expect(
      (await post(replay, { ...preview, dry: false })).json().data.replayEvents
        .__typename,
    ).toBe("IdempotencyKeyConflict");
    const execute = { filter, dry: false, key: key() };
    const results = await Promise.all([
      post(replay, execute),
      post(replay, execute),
    ]);
    for (const result of results)
      expect(result.json().data.replayEvents.count).toBe(1);
    expect(await jobs.countDocuments()).toBe(2);
    const copy = await jobs.findOne({ kind: "replay" });
    expect(copy?.replayOf).toEqual(job._id);
    expect(copy?._id.equals(job._id)).toBe(false);
    const range = {
      endpointId: endpoint,
      receivedFrom: now.toISOString(),
      receivedTo: new Date(+now + 1000).toISOString(),
    };
    expect(
      (await post(replay, { filter: range, dry: true, key: key() })).json().data
        .replayEvents.count,
    ).toBe(1);
    expect(
      (await post(replay, { filter: {}, dry: false, key: key() })).json()
        .errors[0].extensions.code,
    ).toBe("BAD_USER_INPUT");
  }, 15000);

  test("replay accepts a preview at 10,000 originals and refuses 10,001 without enqueuing", async () => {
    const { db, post } = await setup();
    const now = new Date();
    const events = Array.from({ length: 101 }, () => eventRow(now));
    const endpoints = Array.from({ length: 100 }, (_, index) =>
      endpointRow("end_" + String(index).padStart(16, "0"), tenant, now),
    );
    await db.collection<{ _id: string }>("endpoints").insertMany(endpoints);
    await db.collection("events").insertMany(events);
    const jobs = db.collection("deliveries");
    for (const event of events.slice(0, 100)) {
      await jobs.insertMany(
        endpoints.map((ep) => deliveryRow(event, "SUCCEEDED", now, ep._id)),
      );
    }
    const filter = {
      eventIds: events.map((event) =>
        encodeGlobalID("PaymentEvent", String(event._id)),
      ),
    };
    const preview = await post(replay, { filter, dry: true, key: key() });
    expect(preview.json().data.replayEvents).toMatchObject({
      __typename: "ReplayResult",
      count: 10000,
      dryRun: true,
    });
    await jobs.insertOne(
      deliveryRow(events[100], "SUCCEEDED", now, endpoints[0]._id),
    );
    const refused = await post(replay, { filter, dry: false, key: key() });
    expect(refused.json().data.replayEvents).toEqual({
      __typename: "ReplayTooLarge",
      count: 10001,
      max: 10000,
    });
    expect(await jobs.countDocuments({ kind: "replay" })).toBe(0);
  }, 60000);

  test("SLO CLI agrees with GraphQL p95, then exits 1 when the local ERP goes offline", async () => {
    const { db, post } = await setup();
    const erp = createServer((req, res) => {
      req.resume();
      res.end("accepted");
    });
    erp.listen(0, "localhost");
    await once(erp, "listening");
    try {
      const url =
        "http://localhost:" + (erp.address() as AddressInfo).port + "/erp";
      const id = (await post(create, { url, key: key() })).json().data
        .createEndpoint.endpointId;
      const destination = endpointKey(id);
      if (!destination) throw new Error("Missing destination");
      async function deliver(endpointId: string) {
        const event = eventRow(new Date(Date.now() - 1000));
        await db.collection("events").insertOne(event);
        await db
          .collection("deliveries")
          .insertOne(
            deliveryRow(event, "PENDING", event.receivedAt, endpointId),
          );
        expect(
          await workOnce(db, "slo-test", {
            ...keys,
            deliveryTimeoutMs: 1000,
            leaseMs: 30000,
            maxAttempts: 1,
            backoffBaseMs: 1000,
            backoffMaxMs: 60000,
          }),
        ).toBe("completed");
        await delay(20);
      }
      await deliver(destination);
      const health = (
        await post(
          "query($id:ID!){endpointHealth(endpointId:$id,window:H1){lagP95Ms attemptDurationP95Ms}}",
          { id },
        )
      ).json().data.endpointHealth;
      const healthy = await cli(db);
      expect(healthy.code).toBe(0);
      expect(healthy.metrics).toMatchObject({
        ...health,
        successRate1h: 1,
        successRate24h: 1,
        dead15m: 0,
        alerts: [],
      });
      expect(healthy.metrics.lagP95Ms).not.toBeNull();
      erp.close();
      await once(erp, "close");
      await deliver(destination);
      const down = await cli(db);
      expect(down.code).toBe(1);
      expect(down.metrics).toMatchObject({
        successRate24h: 0.5,
        dead15m: 1,
        alerts: ["success", "dead"],
      });
    } finally {
      if (erp.listening) erp.close();
    }
  }, 30000);
  test("SSE filters tenant and endpoint and resumes 400 changes after a server restart", async () => {
    const { db } = await setup();
    const now = new Date();
    await db
      .collection<{ _id: string }>("endpoints")
      .insertMany([
        endpointRow(endpointA, tenant, now),
        endpointRow(endpointB, "tenant-b", now),
      ]);
    const credential = key();
    const authTokens = {
      [createHash("sha256").update(credential).digest("hex")]: {
        tenantId: tenant,
        role: "viewer" as const,
      },
    };
    async function open() {
      const { app } = graphqlApp(db, { authTokens });
      apps.push(app);
      const address = await app.listen({ host: "127.0.0.1", port: 0 });
      const controller = new AbortController();
      const body = (id: string) =>
        JSON.stringify({
          query:
            "subscription($id:ID!){deliveryUpdated(endpointId:$id){kind deliveryId endpointId}}",
          variables: { id },
        });
      const headers = {
        authorization: "Bearer " + credential,
        accept: "text/event-stream",
        "content-type": "application/json",
      };
      const request = (id: string) =>
        fetch(address + "/graphql", {
          method: "POST",
          body: body(id),
          headers,
          signal: AbortSignal.any([
            controller.signal,
            AbortSignal.timeout(45000),
          ]),
        });
      const forbidden = await request(encodeGlobalID("Endpoint", endpointB));
      expect(await forbidden.text()).toContain("NOT_FOUND");
      const response = await request(endpoint);
      expect(response.headers.get("content-type")).toContain(
        "text/event-stream",
      );
      if (!response.body) throw new Error("Missing SSE body");
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      async function nextId(): Promise<string> {
        for (;;) {
          const end = buffer.indexOf("\n\n");
          if (end < 0) {
            const chunk = await reader.read();
            if (chunk.done) throw new Error("Unexpected end of stream");
            buffer += decoder.decode(chunk.value, { stream: true });
            continue;
          }
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          const line = frame
            .split("\n")
            .find((value) => value.startsWith("data: "));
          if (!line) continue;
          const update = JSON.parse(line.slice(6)).data.deliveryUpdated;
          expect(update).toMatchObject({
            kind: "updated",
            endpointId: endpoint,
          });
          return update.deliveryId;
        }
      }
      async function close() {
        controller.abort();
        await app.close();
      }
      return { nextId, close };
    }
    const jobs = db.collection("deliveries");
    const idle = await open();
    await idle.close();
    const initial = deliveryRow(eventRow(now));
    const global = (id: ObjectId) =>
      encodeGlobalID("Delivery", id.toHexString());
    await jobs.insertMany([
      deliveryRow(eventRow(now, "tenant-b"), "DEAD", now, endpointB),
      deliveryRow(eventRow(now), "DEAD", now, "end_cccccccccccccccc"),
      initial,
    ]);
    const first = await open();
    try {
      expect(await first.nextId()).toBe(global(initial._id));
      await vi.waitFor(
        async () =>
          expect(
            await db
              .collection("change_stream_tokens")
              .countDocuments({ "resumeToken._data": { $exists: true } }),
          ).toBe(1),
        { timeout: 5000 },
      );
    } finally {
      await first.close();
    }
    const backlog = Array.from({ length: 400 }, () =>
      deliveryRow(eventRow(now)),
    );
    await jobs.insertMany(backlog);
    const second = await open();
    const remaining = new Set(backlog.map((row) => global(row._id)));
    try {
      for (let i = 0; i < 410 && remaining.size; i++)
        remaining.delete(await second.nextId());
      expect(remaining.size).toBe(0);
    } finally {
      await second.close();
    }
  }, 60000);
});
