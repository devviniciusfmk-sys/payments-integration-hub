import { readFileSync } from "node:fs";
import { type Db, MongoClient } from "mongodb";
import { expect, test, vi } from "vitest";
import { destinationError } from "../src/graphql/endpoints.ts";
import type { ReadContext } from "../src/graphql/read-store.ts";
import { objectives } from "../src/graphql/slo.ts";
import { subscribeUpdates } from "../src/graphql/updates.ts";
import { graphqlApp } from "./helpers/graphql.ts";

const key = 'idempotencyKey:"test_key_12345678"';
test.each([
  'createEndpoint(url:"https://example.test",eventTypes:[PAYMENT_CAPTURED],' +
    key +
    ")",
  'rotateEndpointSecret(endpointId:"bad",' + key + ")",
  'retryDelivery(deliveryId:"bad",' + key + ")",
  'replayEvents(filter:{eventIds:["bad"]},' + key + ")",
  'pauseEndpoint(endpointId:"bad")',
  'resumeEndpoint(endpointId:"bad")',
])("viewer cannot invoke %s", async (operation) => {
  const client = new MongoClient("mongodb://127.0.0.1:1", {
    serverSelectionTimeoutMS: 50,
  });
  const { app, post, viewer } = graphqlApp(client.db("unit"));
  try {
    const result = await post(
      "mutation {" + operation + "{__typename}}",
      {},
      viewer,
    );
    expect(result.json().errors[0].extensions.code).toBe("FORBIDDEN");
  } finally {
    await app.close();
    await client.close();
  }
});

test("rejects invalid destination syntax and non-public addresses before creation", async () => {
  for (const [text, reason] of [
    ["http://example.test", "SCHEME"],
    ["https://user@example.test", "CREDENTIALS"],
    ["https://example.test:25", "PORT"],
    ["https://127.0.0.1", "PRIVATE_ADDRESS"],
    ["https://localhost", "PRIVATE_ADDRESS"],
  ])
    expect(await destinationError(text, false)).toBe(reason);
});

test("SLO limits accept the edges and reject invalid goals", () => {
  expect(objectives({})).toEqual({
    SLO_DEAD_MAX_15M: 0,
    SLO_SUCCESS_RATE: 0.99,
    SLO_LAG_P95_MS: 60000,
  });
  expect(
    objectives({
      SLO_LAG_P95_MS: "1000",
      SLO_SUCCESS_RATE: "1",
      SLO_DEAD_MAX_15M: "1000",
    }).SLO_LAG_P95_MS,
  ).toBe(1000);
  for (const env of [
    { SLO_LAG_P95_MS: "999" },
    { SLO_SUCCESS_RATE: "99" },
    { SLO_DEAD_MAX_15M: "-1" },
  ])
    expect(() => objectives(env)).toThrow();
});

test("expired change history publishes resync and switches from startAfter to current time", async () => {
  const controller = new AbortController();
  const resumeToken = { _data: "old" };
  const updateOne = vi.fn();
  const watch = vi
    .fn()
    .mockReturnValueOnce({
      tryNext: async () => {
        throw Object.assign(new Error("expired"), { code: 286 });
      },
      close: vi.fn(),
    })
    .mockReturnValueOnce({
      tryNext: async () => {
        controller.abort();
        return null;
      },
      close: vi.fn(),
    });
  const db = {
    command: async () => ({ operationTime: 42 }),
    collection: () => ({
      watch,
      findOneAndUpdate: async () => ({ resumeToken }),
      updateOne,
    }),
  } as unknown as Db;
  const ctx = {
    db,
    tenantId: "tenant-a",
    subscriber: "viewer",
    signal: controller.signal,
  } as ReadContext;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const stream = await subscribeUpdates(ctx);
    expect((await stream.next()).value).toMatchObject({
      kind: "resync",
      deliveryId: null,
    });
    expect((await stream.next()).done).toBe(true);
    expect(watch.mock.calls[0][1].startAfter).toEqual(resumeToken);
    expect(watch.mock.calls[1][1].startAtOperationTime).toBe(42);
    expect(watch.mock.calls[1][1]).not.toHaveProperty("startAfter");
    expect(updateOne).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
  } finally {
    warn.mockRestore();
  }
});

test("migration and API load the same optional .env before reading the receipt lifetime", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
  for (const command of [scripts.migrate, scripts.start]) {
    expect(command.split(" ")).toContain("--env-file-if-exists=.env");
  }
});
