import { createHmac, randomBytes } from "node:crypto";
import { encodeGlobalID } from "@pothos/plugin-relay";
import { getOperationAST, parse } from "graphql";
import {
  Binary,
  type CommandStartedEvent,
  type CommandSucceededEvent,
  type Db,
  type Document,
  Long,
  MongoClient,
  ObjectId,
} from "mongodb";
import {
  afterAll,
  afterEach,
  beforeAll,
  expect,
  suite,
  test,
  vi,
} from "vitest";
import { up as applyCollections } from "../migrations/0001-collections.ts";
import { up as applyIndexes } from "../migrations/0400-graphql-indexes.ts";
import { applyMigration, migrationChecksum } from "../src/db/migrate.ts";
import { endpointMetrics } from "../src/graphql/endpoint-health.ts";
import { queryCost } from "../src/graphql/limits/cost.ts";
import { fragmentsOf } from "../src/graphql/limits/document.ts";
import { statuses } from "../src/graphql/read-store.ts";
import { graphqlApp } from "./helpers/graphql.ts";
import {
  attemptRow,
  deliveryRow,
  endpointA,
  endpointB,
  endpointRow,
  eventRow,
} from "./helpers/graphql-rows.ts";

const uri = process.env.GRAPHQL_TEST_MONGO_URI;
const started: CommandStartedEvent[] = [];
const succeeded: CommandSucceededEvent[] = [];
const prefix = `hub_c_${randomBytes(6).toString("hex")}`;
const databases: Db[] = [];
const apps: ReturnType<typeof graphqlApp>["app"][] = [];
const day = 86_400_000;
let client: MongoClient;
let captureDb: string | undefined;

function capture(event: CommandStartedEvent) {
  if (event.databaseName === captureDb) started.push(event);
}

function temporaryDatabase() {
  const db = client.db(`${prefix}_${databases.length}`);
  databases.push(db);
  return db;
}

async function setup(overrides: Parameters<typeof graphqlApp>[1] = {}) {
  const db = temporaryDatabase();
  await applyCollections(db);
  await applyIndexes(db);
  const result = graphqlApp(db, overrides);
  apps.push(result.app);
  return { db, ...result };
}

function body(
  response: Awaited<ReturnType<ReturnType<typeof graphqlApp>["post"]>>,
) {
  expect(response.statusCode).toBe(200);
  return response.json();
}

function globalId(type: string, id: string | ObjectId): string {
  return encodeGlobalID(type, String(id));
}

suite.skipIf(!uri)("GraphQL with MongoDB rs0", () => {
  beforeAll(async () => {
    if (
      !uri ||
      !/^mongodb:\/\/127\.0\.0\.1:\d{1,5}\/\?replicaSet=rs0&directConnection=true$/.test(
        uri,
      )
    ) {
      throw new Error(
        "GraphQL Mongo tests require an isolated rs0 on loopback",
      );
    }
    client = new MongoClient(uri, {
      monitorCommands: true,
      serverSelectionTimeoutMS: 5000,
    });
    await client.connect();
    const hello = await client.db("admin").command({ hello: 1 });
    expect(hello).toMatchObject({ setName: "rs0", isWritablePrimary: true });
    client.on("commandStarted", capture);
    client.on("commandSucceeded", (event) => {
      if (captureDb) succeeded.push(event);
    });
  });

  afterEach(async () => {
    captureDb = undefined;
    started.length = 0;
    succeeded.length = 0;
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  afterAll(async () => {
    if (!client) return;
    try {
      for (const db of databases) await db.dropDatabase();
    } finally {
      await client.close();
    }
  });

  test("root IDs hide other tenants, missing documents and invalid formats with the same response", async () => {
    const { db, post, otherTenant } = await setup();
    const event = eventRow(new Date(), "tenant-b");
    const delivery = deliveryRow(event);
    const paymentId = new ObjectId();
    const zero = Long.ZERO;
    await db.collection("events").insertOne(event);
    await db.collection("deliveries").insertOne(delivery);
    await db.collection("payments").insertOne({
      _id: paymentId,
      tenantId: "tenant-b",
      provider: "stripe",
      paymentRef: event.paymentRef,
      state: "captured",
      currency: "BRL",
      currencyConflict: false,
      capturedMinor: Long.fromString("9007199254740993"),
      refundAppliedMinor: zero,
      refundAwaitingCaptureMinor: zero,
      chargebackAppliedMinor: zero,
      netMinor: zero,
      captures: [],
      refunds: [],
      disputes: [],
      anomalies: [],
      capturesOmitted: 0,
      refundsOmitted: 0,
      disputesOmitted: 0,
      anomaliesOmitted: 0,
      eventCount: 1,
      projectedEventCount: 1,
      projectionVersion: 1,
      lastEventAt: event.receivedAt,
      stateVersion: 1,
      updatedAt: event.receivedAt,
    });

    for (const [field, type, id] of [
      ["event", "PaymentEvent", event._id],
      ["payment", "Payment", paymentId],
      ["delivery", "Delivery", delivery._id],
    ] as const) {
      const query = `query($id:ID!) { ${field}(id:$id) { id } }`;
      const expected = JSON.stringify({ data: { [field]: null } });
      captureDb = db.databaseName;
      for (const invalid of [
        globalId("WrongType", id),
        globalId(type, "invalid"),
        ` ${globalId(type, id)}`,
      ]) {
        const response = await post(query, { id: invalid });
        expect(response.body).toBe(expected);
      }
      expect(started).toHaveLength(0);
      captureDb = undefined;
      for (const value of [id, new ObjectId()]) {
        expect((await post(query, { id: globalId(type, value) })).body).toBe(
          expected,
        );
      }
      const own = await post(query, { id: globalId(type, id) }, otherTenant);
      expect(body(own)).toEqual({
        data: { [field]: { id: globalId(type, id) } },
      });
    }
    const ownPayment = await post(
      "query($id:ID!) { payment(id:$id) { capturedMinor } }",
      { id: globalId("Payment", paymentId) },
      otherTenant,
    );
    expect(body(ownPayment).data.payment.capturedMinor).toBe(
      "9007199254740993",
    );
    const ownDelivery = await post(
      "query($id:ID!) { delivery(id:$id) { event { id } } }",
      { id: globalId("Delivery", delivery._id) },
      otherTenant,
    );
    expect(body(ownDelivery).data.delivery.event.id).toBe(
      globalId("PaymentEvent", event._id),
    );
  });

  test("event windows are half-open and a one-sided cursor retains its signed upper bound", async () => {
    const { db, post, otherTenant } = await setup();
    const now = Date.now();
    const at = (days: number) => new Date(now + days * day);
    const [boundary, old, tiedA, tiedB, top, foreign] = [
      eventRow(at(-31)),
      eventRow(new Date(at(-31).getTime() - 1)),
      eventRow(at(-3)),
      eventRow(at(-3)),
      eventRow(at(-1)),
      eventRow(at(-2), "tenant-b"),
    ];
    await db
      .collection("events")
      .insertMany([boundary, old, tiedA, tiedB, top, foreign]);
    const query = `query($filter:EventFilter, $first:Int, $after:String) {
      events(filter:$filter, first:$first, after:$after) {
        edges { node { id } } pageInfo { endCursor hasNextPage }
      }
    }`;
    const ids = (value: ReturnType<typeof body>): string[] =>
      value.data.events.edges.map(
        (edge: { node: { id: string } }) => edge.node.id,
      );
    const id = (event: typeof top) => globalId("PaymentEvent", event._id);
    const page1 = body(
      await post(query, {
        first: 1,
        filter: { receivedFrom: at(-10).toISOString() },
      }),
    );
    expect(ids(page1)).toEqual([id(top)]);
    expect(page1.data.events.pageInfo.hasNextPage).toBe(true);
    const after = page1.data.events.pageInfo.endCursor;
    const firstTo = new Date(now + day);
    const first = body(
      await post(query, {
        first: 1,
        filter: { receivedTo: firstTo.toISOString() },
      }),
    );
    const outside = eventRow(firstTo);
    await db.collection("events").insertOne(outside);
    const second = body(
      await post(query, {
        after: first.data.events.pageInfo.endCursor,
        filter: { receivedTo: firstTo.toISOString() },
      }),
    );
    expect(ids(second)).toEqual([id(tiedB), id(tiedA)]);

    // An advancing clock would make a freshly normalized interval too long.
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 32 * day);
    try {
      const response = await post(query, {
        after,
        filter: { receivedFrom: at(-10).toISOString() },
      });
      expect(ids(body(response))).toEqual([id(tiedB), id(tiedA)]);
    } finally {
      clock.mockRestore();
    }
    const direct = body(
      await post(query, {
        filter: { receivedTo: new Date(now).toISOString() },
      }),
    );
    expect(ids(direct)).toEqual([id(top), id(tiedB), id(tiedA), id(boundary)]);
    const empty = body(
      await post(query, {
        filter: { receivedFrom: at(-1), receivedTo: at(-1) },
      }),
    );
    expect(ids(empty)).toEqual([]);
    for (const [variables, credential] of [
      [{ filter: { receivedFrom: at(-32).toISOString() } }, undefined],
      [{ after, filter: { receivedFrom: at(-9).toISOString() } }, undefined],
      [{ after, filter: { receivedFrom: at(-10).toISOString() } }, otherTenant],
    ] as const) {
      expect(
        body(await post(query, variables, credential)).errors[0].extensions
          .code,
      ).toBe("BAD_USER_INPUT");
    }
    const cross = await post(
      "query($after:String){deliveries(after:$after){pageInfo{hasNextPage}}}",
      { after },
    );
    expect(body(cross).errors[0].message).toBe("invalid cursor");
  });

  test("raw payload bytes, expiry, metadata and scope remain distinct", async () => {
    const { db, post, viewer } = await setup();
    const event = eventRow(new Date());
    const input = Buffer.from(
      ' { "id": "evt_demo", "name": "ação" }\n',
      "utf8",
    );
    const raw = {
      _id: event.rawPayloadId,
      eventId: event._id,
      tenantId: event.tenantId,
      body: new Binary(input),
      contentType: "application/json; charset=utf-8",
      receivedAt: event.receivedAt,
    };
    await db.collection("events").insertOne(event);
    const rawPayloads = db.collection("raw_payloads");
    await rawPayloads.insertOne(raw);
    const query =
      "query($id: ID!) { event(id:$id) { rawPayload { contentType sizeBytes receivedAt bodyBase64 } } }";
    const variables = { id: globalId("PaymentEvent", event._id) };
    const operator = body(await post(query, variables));
    expect(operator.errors).toBeUndefined();
    const returned = operator.data.event.rawPayload;
    expect(returned).toMatchObject({
      sizeBytes: input.length,
      receivedAt: event.receivedAt.toISOString(),
    });
    const bytes = Buffer.from(returned.bodyBase64, "base64");
    expect(bytes.equals(input)).toBe(true);
    const key = randomBytes(32);
    const signature = (value: Buffer) =>
      createHmac("sha256", key)
        .update("1700000000.")
        .update(value)
        .digest("hex");
    expect(signature(bytes)).toBe(signature(input));

    const restricted = body(await post(query, variables, viewer));
    expect(restricted.data.event.rawPayload).toEqual({
      ...returned,
      bodyBase64: null,
    });
    expect(restricted.errors[0]).toMatchObject({
      message: "Forbidden",
      path: ["event", "rawPayload", "bodyBase64"],
      extensions: { code: "FORBIDDEN" },
    });
    await rawPayloads.updateOne(
      { _id: raw._id },
      { $set: { tenantId: "tenant-b" } },
    );
    expect(body(await post(query, variables))).toEqual({
      data: { event: { rawPayload: null } },
    });
    await rawPayloads.updateOne(
      { _id: raw._id },
      { $set: { tenantId: event.tenantId, eventId: new ObjectId() } },
    );
    expect(body(await post(query, variables))).toEqual({
      data: { event: { rawPayload: null } },
    });
    await rawPayloads.updateOne(
      { _id: raw._id },
      {
        $set: {
          eventId: event._id,
          receivedAt: new Date(Date.now() - 8 * day),
        },
      },
    );
    expect(body(await post(query, variables))).toEqual({
      data: { event: { rawPayload: null } },
    });
    await rawPayloads.deleteOne({ _id: raw._id });
    expect(body(await post(query, variables))).toEqual({
      data: { event: { rawPayload: null } },
    });
  });

  test("endpoint health shares exact p95 and isolates the server-clock interval", async () => {
    const { db, post, viewer } = await setup();
    const now = new Date();
    const to = new Date(now.getTime() + 1000);
    const from = new Date(to.getTime() - 3_600_000);
    const endpointEmpty = "end_eeeeeeeeeeeeeeee";
    await db
      .collection<{ _id: string }>("endpoints")
      .insertMany([
        endpointRow(endpointA, "tenant-a", now),
        endpointRow(endpointB, "tenant-b", now),
        endpointRow(endpointEmpty, "tenant-a", now),
      ]);
    const event = eventRow(new Date(from.getTime() - 40 * day));
    await db.collection("events").insertOne(event);
    const deliveries = [
      deliveryRow(event, "SUCCEEDED", now),
      deliveryRow(event, "DEAD", now),
    ];
    deliveries[1].kind = "replay";
    await db.collection("deliveries").insertMany([
      { ...deliveries[0] },
      { ...deliveries[1], replayOf: deliveries[0]._id },
      ...[0, 1].map(() => ({
        ...deliveryRow(event, "SUCCEEDED", now),
        kind: "replay",
        replayOf: deliveries[0]._id,
      })),
      {
        ...deliveryRow(event, "DEAD", new Date(from.getTime() - 5000)),
        kind: "replay",
        replayOf: deliveries[0]._id,
      },
    ]);
    const attempts = Array.from({ length: 20 }, (_, i) =>
      attemptRow(
        deliveries[0],
        i + 1,
        i === 0 ? from : now,
        i < 2 ? "success" : "circuit_open",
      ),
    );
    const atUpperBound = attemptRow(deliveries[0], 101, to);
    await db
      .collection("delivery_attempts")
      .insertMany([...attempts, atUpperBound]);
    const exact = await endpointMetrics(db, "tenant-a", endpointA, from, to);
    expect(exact).toEqual({
      attempts: 20,
      attemptsSucceeded: 2,
      attemptsFailed: 18,
      attemptDurationP95Ms: 19,
      deliveriesSucceeded: 3,
      deliveriesDead: 1,
      successRate: 0.75,
      lagP95Ms: String(now.getTime() + 2 - event.receivedAt.getTime()),
    });
    const query = `query($id:ID!) { endpointHealth(endpointId:$id,window:H1) {
      endpointId window from to attempts attemptsSucceeded attemptsFailed attemptDurationP95Ms
      deliveriesSucceeded deliveriesDead successRate lagP95Ms
    } }`;
    const id = globalId("Endpoint", endpointA);
    const {
      from: start,
      to: end,
      ...health
    } = body(await post(query, { id }, viewer)).data.endpointHealth;
    expect(Date.parse(end) - Date.parse(start)).toBe(3_600_000);
    expect(
      (await post(query.replace("window:H1", 'window:"24h"'), { id })).json()
        .errors,
    ).toBeDefined();
    expect(health).toEqual({
      endpointId: id,
      window: "H1",
      ...(await endpointMetrics(
        db,
        "tenant-a",
        endpointA,
        new Date(start),
        new Date(end),
      )),
    });
    for (const value of [
      globalId("Endpoint", endpointB),
      globalId("Delivery", new ObjectId()),
      globalId("Endpoint", "end_zzzzzzzzzzzzzzzz"),
    ]) {
      expect(body(await post(query, { id: value }))).toEqual({
        data: { endpointHealth: null },
      });
    }
    expect(
      body(await post(query, { id: globalId("Endpoint", endpointEmpty) })).data
        .endpointHealth,
    ).toMatchObject({
      attempts: 0,
      attemptsSucceeded: 0,
      attemptsFailed: 0,
      attemptDurationP95Ms: null,
      deliveriesSucceeded: 0,
      deliveriesDead: 0,
      successRate: null,
      lagP95Ms: null,
    });
    await db
      .collection("delivery_attempts")
      .deleteMany({ tenantId: "tenant-a" });
    await db.collection("delivery_attempts").insertOne(attempts[0]);
    expect(
      (await endpointMetrics(db, "tenant-a", endpointA, from, to))
        .attemptDurationP95Ms,
    ).toBe(1);
    await db
      .collection("delivery_attempts")
      .insertMany(
        Array.from({ length: 99 }, (_, i) =>
          attemptRow(deliveries[0], i + 2, now),
        ),
      );
    expect(
      (await endpointMetrics(db, "tenant-a", endpointA, from, to))
        .attemptDurationP95Ms,
    ).toBe(95);
  });

  test("N1/N2: real HTTP batches twenty event trees and rejects the literal query before database reads", async () => {
    const { db, app, postOverHttp } = await setup({ graphqlMaxDepth: 10 });
    const defaults = graphqlApp(db);
    apps.push(defaults.app);
    const [address, defaultAddress] = await Promise.all(
      [app, defaults.app].map((server) =>
        server.listen({ host: "127.0.0.1", port: 0 }),
      ),
    );
    const now = new Date();
    const events = Array.from({ length: 20 }, () => eventRow(now));
    const foreign = eventRow(now, "tenant-b");
    const deliveries = events.flatMap((event) =>
      [endpointA, endpointB, "end_cccccccccccccccc"].map((endpoint, index) => ({
        ...deliveryRow(event, "SUCCEEDED", now, endpoint),
        createdAt: new Date(now.getTime() + index),
      })),
    );
    const attempts = deliveries.flatMap((delivery, index) =>
      [3, 1, 2].map((attempt) =>
        attemptRow(delivery, attempt + (index % 3) * 10, now),
      ),
    );
    await db.collection("events").insertMany([...events, foreign]);
    await db.collection("deliveries").insertMany([
      ...deliveries,
      {
        ...deliveryRow(foreign),
        eventId: events[0]._id,
        endpointId: "end_dddddddddddddddd",
        createdAt: new Date(now.getTime() - 1),
      },
    ]);
    await db
      .collection("delivery_attempts")
      .insertMany([
        ...attempts,
        { ...attemptRow(deliveries[0], 4, now), tenantId: foreign.tenantId },
      ]);

    const literal = `{ events(first: 20) { edges { node {
      deliveries { edges { node { attempts { edges { node { attemptNo } } } } } }
    } } } }`;
    captureDb = db.databaseName;
    const rejected = await defaults.postOverHttp(defaultAddress, literal);
    expect(rejected.errors[0].extensions.code).toBe("GRAPHQL_MAX_DEPTH");
    expect(started).toHaveLength(0);
    console.info("Mongo N2: rejected at depth 8; commands=0");

    const query = literal
      .replace("deliveries {", "deliveries(first: 2) {")
      .replace("attempts {", "attempts(first: 2) {");
    const document = parse(query);
    const operation = getOperationAST(document);
    if (!operation) throw new Error("N1 query must contain one operation");
    expect(queryCost(operation.selectionSet, fragmentsOf(document))).toBe(421);
    const result = await postOverHttp(address, query);
    captureDb = undefined;

    const deliveryEdge = (offset: number) => ({
      node: {
        attempts: {
          edges: [1, 2].map((attemptNo) => ({
            node: { attemptNo: attemptNo + offset },
          })),
        },
      },
    });
    expect(result).toEqual({
      data: {
        events: {
          edges: events.map(() => ({
            node: {
              deliveries: { edges: [deliveryEdge(0), deliveryEdge(10)] },
            },
          })),
        },
      },
    });

    const queries = new Set(["find", "aggregate", "count", "distinct"]);
    const initial = started.filter((event) => queries.has(event.commandName));
    const continuing = started.filter(
      (event) => event.commandName === "getMore",
    );
    expect(initial.map(({ commandName }) => commandName)).toEqual([
      "find",
      "aggregate",
      "aggregate",
    ]);
    expect(started).toHaveLength(initial.length + continuing.length);
    const queryIds = new Set(initial.map(({ requestId }) => requestId));
    const cursorIds = new Set(
      succeeded
        .filter(({ requestId }) => queryIds.has(requestId))
        .map(({ reply }) => String((reply as Document).cursor?.id)),
    );
    for (const { command } of continuing) {
      expect(cursorIds.has(String(command.getMore))).toBe(true);
    }
    console.info(
      `Mongo N1: cost=421; ${initial.map(({ commandName }) => commandName).join(", ")}; getMore=${continuing.length}`,
    );
  });

  test("migration 0400 upgrades an existing 0001 database and can run twice", async () => {
    const db = temporaryDatabase();
    await applyCollections(db);
    const migrations = db.collection<{ _id: number; checksum: string }>(
      "_migrations",
    );
    const original = { _id: 1, checksum: migrationChecksum() };
    await migrations.insertOne(original);
    const env = { MONGODB_URI: uri, MONGODB_DB: db.databaseName };
    expect(await applyMigration(env)).toBe(0);
    expect(await applyMigration(env)).toBe(0);
    expect(await migrations.findOne({ _id: 1 })).toEqual(original);
    expect(await migrations.findOne({ _id: 400 })).toMatchObject({
      name: "0400-graphql-indexes",
      checksum: migrationChecksum("0400-graphql-indexes"),
    });
    const indexes = await db.collection("discrepancies").indexes();
    expect(indexes.map(({ name }) => name)).toEqual(
      expect.arrayContaining(["graphql_by_detected", "graphql_open_detected"]),
    );
  });

  test("delivery and discrepancy connections keep their index order on Mongo", async () => {
    const { db, post } = await setup();
    const now = new Date();
    const event = eventRow(now);
    const deliveries = statuses.map((status, index) =>
      deliveryRow(event, status, now, `end_${String(index + 1).repeat(16)}`),
    );
    await db.collection("deliveries").insertMany(deliveries);
    const discrepancy = {
      tenantId: event.tenantId,
      kind: "amount_mismatch",
      paymentRef: event.paymentRef,
      expected: {},
      found: {},
      detectedAt: now,
    };
    const [open, closed, foreign] = [
      new ObjectId(),
      new ObjectId(),
      new ObjectId(),
    ];
    await db.collection("discrepancies").insertMany([
      { ...discrepancy, _id: open, resolvedAt: null },
      { ...discrepancy, _id: closed, resolvedAt: now },
      { ...discrepancy, _id: foreign, tenantId: "tenant-b", resolvedAt: null },
    ]);

    for (const { field, args, type, ids, index, sortMerge } of [
      {
        field: "deliveries",
        args: "",
        type: "Delivery",
        ids: deliveries.map(({ _id }) => _id).reverse(),
        index: "by_tenant_status",
        sortMerge: true,
      },
      {
        field: "deliveries",
        args: ", filter:{status:DEAD}",
        type: "Delivery",
        ids: [deliveries[3]._id],
        index: "by_tenant_status",
        sortMerge: false,
      },
      {
        field: "discrepancies",
        args: "",
        type: "Discrepancy",
        ids: [closed, open],
        index: "graphql_by_detected",
        sortMerge: false,
      },
      {
        field: "discrepancies",
        args: ", filter:{open:true}",
        type: "Discrepancy",
        ids: [open],
        index: "graphql_open_detected",
        sortMerge: false,
      },
      {
        field: "discrepancies",
        args: ", filter:{open:false}",
        type: "Discrepancy",
        ids: [closed],
        index: "graphql_by_detected",
        sortMerge: false,
      },
    ]) {
      started.length = 0;
      captureDb = db.databaseName;
      const data = body(
        await post(`{ ${field}(first:5${args}) { edges { node { id } } } }`),
      );
      captureDb = undefined;
      expect(data).toEqual({
        data: {
          [field]: {
            edges: ids.map((id) => ({ node: { id: globalId(type, id) } })),
          },
        },
      });
      expect(started.map(({ commandName }) => commandName)).toEqual(["find"]);
      const { find, filter, sort, limit, hint } = started[0].command;
      expect(limit).toBe(6);
      const result = await db.command({
        explain: { find, filter, sort, limit, hint },
      });
      const winning: Document = result.queryPlanner.winningPlan;
      const stages = JSON.stringify(winning.queryPlan ?? winning);
      expect(stages).toContain(`"indexName":"${index}"`);
      expect(stages).not.toContain('"stage":"SORT"');
      expect(stages.includes('"stage":"SORT_MERGE"')).toBe(sortMerge);
      console.info(
        `Mongo explain: ${field}${args} uses ${index}${sortMerge ? " + SORT_MERGE" : ""}`,
      );
    }
  });

  test("DEAD M1–M5 uses the transition time, a half-open window and both scope keys", async () => {
    const { db } = await setup();
    const to = new Date();
    const minute = 60_000;
    const at = (offset: number) => new Date(to.getTime() + offset * minute);
    const own = eventRow(at(-180));
    const foreign = eventRow(at(-180), "tenant-b");
    const deliveries = db.collection("deliveries");
    const counts = async () =>
      (await endpointMetrics(db, "tenant-a", endpointA, at(-15), to))
        .deliveriesDead;
    const dead = deliveryRow(own, "DEAD", at(-5));
    await deliveries.insertOne(dead);
    expect(await counts()).toBe(1); // M1
    await deliveries.updateOne(
      { _id: dead._id },
      { $set: { updatedAt: at(-16) } },
    );
    expect(await counts()).toBe(0); // M2
    await deliveries.updateOne(
      { _id: dead._id },
      { $set: { updatedAt: at(-15) } },
    );
    expect(await counts()).toBe(1); // M3, lower endpoint
    await deliveries.updateOne({ _id: dead._id }, { $set: { updatedAt: to } });
    expect(await counts()).toBe(0); // M3, upper endpoint
    await deliveries.updateOne(
      { _id: dead._id },
      { $set: { updatedAt: at(-5), status: "PENDING" } },
    );
    expect(await counts()).toBe(0); // M4
    await deliveries.insertMany([
      deliveryRow(own, "DEAD", at(-5), endpointB),
      deliveryRow(foreign, "DEAD", at(-5)),
    ]);
    expect(await counts()).toBe(0); // M5
  });
});
