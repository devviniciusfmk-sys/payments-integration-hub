import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { runInNewContext } from "node:vm";
import { getIntrospectionQuery, parse } from "graphql";
import { MongoClient } from "mongodb";
import { afterEach, expect, test, vi } from "vitest";
import { type Config, readGraphqlCursorKey } from "../src/config.ts";
import { queryCost } from "../src/graphql/limits/cost.ts";
import { fragmentsOf, parseDocument } from "../src/graphql/limits/document.ts";
import { schema } from "../src/graphql/schema.ts";
import { graphqlApp } from "./helpers/graphql.ts";

const client = new MongoClient("mongodb://127.0.0.1:1", {
  serverSelectionTimeoutMS: 50,
});
const apps: ReturnType<typeof graphqlApp>["app"][] = [];
function server(config: Partial<Config> = {}) {
  const result = graphqlApp(client.db("graphql_unit"), config);
  apps.push(result.app);
  return result;
}
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await client.close();
});

test("API authentication runs before body parsing and protects GET with a query", async () => {
  const { app, post } = server({
    nodeEnv: "development",
    graphqlIntrospection: true,
  });
  await expect(
    app.inject({
      method: "POST",
      url: "/graphql",
      headers: { "content-type": "application/json", accept: "text/html" },
      payload: "{ ",
    }),
  ).resolves.toMatchObject({ statusCode: 401 });
  for (const accept of [
    "application/json",
    "application/graphql-response+json",
    "*/*",
    "text/html;q=0, application/json",
  ]) {
    const response = await app.inject({
      url: "/graphql?query=%7B__typename%7D",
      headers: { accept },
    });
    expect(response.statusCode).toBe(401);
    expect(response.headers["www-authenticate"]).toBe("Bearer");
    expect(response.json()).toEqual({ error: "unauthorized" });
  }
  expect((await post("{ __typename }")).json()).toEqual({
    data: { __typename: "Query" },
  });
});

test.each([
  ["development", true, 200],
  ["development", false, 401],
  ["test", true, 401],
  ["production", false, 401],
  ["production", true, 401],
] as const)(
  "GraphiQL on %s with flag %s returns %d",
  async (nodeEnv, graphqlIntrospection, statusCode) => {
    const { app } = server({ nodeEnv, graphqlIntrospection });
    for (const url of ["/graphql", "/graphql?query=%7B__typename%7D"]) {
      const response = await app.inject({
        url,
        headers: { accept: "text/html" },
      });
      expect(response.statusCode).toBe(statusCode);
      if (statusCode === 200) {
        expect(response.headers["content-type"]).toContain("text/html");
        expect(response.body).toContain("GraphiQL");
      } else {
        expect(response.json()).toEqual({ error: "unauthorized" });
      }
    }
  },
);

test("a linked query reaches the editor verbatim without executing the operation", async () => {
  const { app, viewer } = server({
    nodeEnv: "development",
    graphqlIntrospection: true,
  });
  const event = schema.getQueryType()?.getFields().event;
  if (!event) throw new Error("Missing event field");
  using resolve = vi.spyOn(event, "resolve");
  const query =
    'query Demo { event(id: "bad") { id } }\n# </script> & "$&" café';
  const search = `?${new URLSearchParams({ query })}`;
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  for (const authenticated of [false, true]) {
    const headers = new Headers({ accept: "text/html" });
    if (authenticated) headers.set("authorization", `Bearer ${viewer}`);
    const page = await fetch(`${origin}/graphql${search}`, { headers });
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    const html = await page.text();
    expect(html).not.toContain("query Demo");
    // Run the shipped page's initializer with a recording editor and no network.
    const init = [...html.matchAll(/<script>([^<]*)<\/script>/g)]
      .map((match) => match[1])
      .find((source) => source.includes("renderYogaGraphiQL"));
    expect(init).toBeDefined();
    const render = vi.fn();
    await runInNewContext(init ?? "", {
      prepareWorkers: () => Promise.resolve(),
      YogaGraphiQL: { renderYogaGraphiQL: render },
      root: "editor",
      location: { search },
      URLSearchParams,
    });
    expect(render).toHaveBeenCalledExactlyOnceWith(
      "editor",
      expect.objectContaining({
        defaultQuery: query,
        defaultTabs: [{ query }],
      }),
    );
  }
  expect(resolve).not.toHaveBeenCalled();
  const execution = await fetch(`${origin}/graphql${search}`, {
    headers: { accept: "application/json", authorization: `Bearer ${viewer}` },
  });
  expect(await execution.json()).toEqual({ data: { event: null } });
  expect(resolve).toHaveBeenCalledTimes(1);
});

test("introspection is off by default and exempt from normal depth only when allowed", async () => {
  const introspection = getIntrospectionQuery();
  expect((await server().post(introspection)).json().errors).toBeDefined();
  const enabled = server({ graphqlIntrospection: true });
  expect((await enabled.post(introspection)).json().errors).toBeUndefined();
  const overDepth =
    '{ __schema { queryType { name } } event(id:"bad") { deliveries { edges { node { event { deliveries { edges { node { id } } } } } } } } }';
  expect((await enabled.post(overDepth)).json().errors[0].extensions.code).toBe(
    "GRAPHQL_MAX_DEPTH",
  );
});

test("production allows normal queries but rejects schema introspection", async () => {
  const { post } = server({
    nodeEnv: "production",
    graphqlIntrospection: false,
  });
  expect((await post("{ __typename }")).json()).toEqual({
    data: { __typename: "Query" },
  });
  for (const query of [
    "{ __schema { queryType { name } } }",
    '{ __type(name: "Query") { name } }',
  ]) {
    const result = (await post(query)).json();
    expect(result.data).toBeUndefined();
    expect(result.errors[0].message).toMatch(/introspection/i);
  }
});

test("allows depth 8 and rejects 9 through a named fragment", async () => {
  const { post } = server();
  const query = (inside: string) => `{ event(id: "bad") { ...Outer } }
    fragment Outer on PaymentEvent {
       deliveries { edges { node { event { deliveries { edges { ${inside} } } } } } }
    }`;
  expect((await post(query("cursor"))).json()).toEqual({
    data: { event: null },
  });
  expect(
    (await post(query("node { id }"))).json().errors[0].extensions.code,
  ).toBe("GRAPHQL_MAX_DEPTH");
});

function measure(source: string) {
  const document = parse(source);
  const [operation] = document.definitions;
  if (operation.kind !== "OperationDefinition") {
    throw new Error("expected operation");
  }
  return queryCost(operation.selectionSet, fragmentsOf(document));
}

test("connection cost defaults to 20, counts fragments and is 84 in the contract example", () => {
  for (const args of ["", "(first:20)"]) {
    expect(
      measure(`{ events${args} { ...Slice } } fragment Slice on PaymentEventConnection {
      edges { node { id type } } pageInfo { hasNextPage endCursor }
    }`),
    ).toBe(84);
  }
  expect(measure('{ payment(id:"bad") { captures { ref __typename } } }')).toBe(
    52,
  );
});

test("cost accepts 1000, rejects 1001 and evaluates variable and nested first", async () => {
  const { post } = server();
  const fields =
    "id type provider providerType typeRank paymentRef receivedAt occurredAt";
  const exact = (
    extra: string,
  ) => `{ large: events(first:90) @skip(if:true) { edges { node { ${fields} } } }
    small: events(first:24) @skip(if:true) { edges { node { id type } } }
    event(id:"bad") { id ${extra} } }`;
  expect(measure(exact(""))).toBe(1000);
  expect((await post(exact(""))).json()).toEqual({ data: { event: null } });
  expect((await post(exact("type"))).json().errors[0].extensions.code).toBe(
    "GRAPHQL_MAX_COST",
  );
  const variables =
    'query Read($size: Int = 20) { event(id:"bad") { deliveries(first: $size) { edges { node { id } } } } }';
  expect((await post(variables, { size: 100 })).json()).toEqual({
    data: { event: null },
  });
  expect((await post(variables, { size: 101 })).json().errors[0]).toMatchObject(
    {
      message: "first must be between 1 and 100",
      extensions: { code: "BAD_USER_INPUT" },
    },
  );
});

test("alias, token and UTF-8 document limits pass at the edge and reject one above", async () => {
  const { post } = server();
  const aliases = (count: number) =>
    `{ ${Array.from({ length: count }, (_, i) => `a${i}:__typename`).join(" ")} }`;
  expect(Object.keys((await post(aliases(15))).json().data)).toHaveLength(15);
  expect((await post(aliases(16))).json().errors[0].extensions.code).toBe(
    "GRAPHQL_MAX_ALIASES",
  );
  const tokens = (count: number) => `{ ${"x ".repeat(count)} }`;
  expect(() => parseDocument(tokens(1998))).not.toThrow();
  expect(() => parseDocument(tokens(1999))).toThrow("more than 2000 tokens");
  const padding = (bytes: number) =>
    "{__typename}#" +
    "é".repeat((bytes - 13) / 2) +
    (bytes % 2 === 0 ? " " : "");
  expect(Buffer.byteLength(padding(16384))).toBe(16384);
  expect((await post(padding(16384))).json().errors).toBeUndefined();
  expect((await post(padding(16385))).json().errors[0].extensions.code).toBe(
    "GRAPHQL_MAX_DOCUMENT",
  );
});

test("batching, relay node queries and backwards pagination are disabled", async () => {
  const { app, post, viewer } = server();
  const response = await app.inject({
    method: "POST",
    url: "/graphql",
    headers: { authorization: `Bearer ${viewer}` },
    payload: [{ query: "{ __typename }" }, { query: "{ __typename }" }],
  });
  expect(response.json().errors[0].message).toMatch(/batch/i);
  for (const query of [
    '{ node(id: "bad") { id } }',
    '{ nodes(ids: ["bad"]) { id } }',
    "{ events(last: 1) { pageInfo { hasNextPage } } }",
    '{ deliveries(before: "bad") { pageInfo { hasNextPage } } }',
    '{ endpointHealth(endpointId:"bad", window:"24h") { attempts } }',
  ]) {
    expect((await post(query)).json().errors).toBeDefined();
  }
});

test("startup rejects missing and short cursor keys without printing their value", () => {
  const root = mkdtempSync(join(tmpdir(), "hub-c-start-"));
  try {
    const authFile = join(root, "tokens.json");
    writeFileSync(
      authFile,
      JSON.stringify({
        [randomBytes(32).toString("hex")]: {
          tenantId: "tenant-a",
          role: "operator",
        },
      }),
      { mode: 0o600 },
    );
    const base = {
      NODE_ENV: "test",
      MONGODB_URI: "mongodb://127.0.0.1:1/hub?replicaSet=rs0",
      MONGODB_DB: "hub",
      AUTH_TOKENS_FILE: authFile,
      ENCRYPTION_KEYS: `v1:${randomBytes(32).toString("base64")}`,
      ENCRYPTION_ACTIVE_KEY: "v1",
    };
    const start = (override: NodeJS.ProcessEnv = {}) =>
      spawnSync(
        process.execPath,
        ["--experimental-strip-types", "src/main.ts"],
        {
          encoding: "utf8",
          timeout: 5_000,
          env: { ...base, ...override },
        },
      );
    const short = randomBytes(12).toString("hex");
    for (const result of [start(), start({ CURSOR_HMAC_SECRET: short })]) {
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        "secret CURSOR_HMAC_SECRET missing or too short",
      );
      expect(result.stderr.includes(short)).toBe(false);
      expect(result.stdout.includes(short)).toBe(false);
    }
    const production = start({
      NODE_ENV: "production",
      GRAPHQL_INTROSPECTION: "true",
      CURSOR_HMAC_SECRET: randomBytes(32).toString("hex"),
    });
    expect(production.status).toBe(1);
    expect(production.stderr).toContain(
      "GRAPHQL_INTROSPECTION introspection is forbidden in production",
    );
  } finally {
    rmSync(root, { recursive: true });
  }
}, 10_000);

test("accepts a synthetic cursor key at the 32 byte minimum", () => {
  const synthetic = randomBytes(16).toString("hex");
  const key = readGraphqlCursorKey({ CURSOR_HMAC_SECRET: synthetic });
  expect(key.length).toBe(32);
  expect(key.equals(Buffer.from(synthetic, "utf8"))).toBe(true);
});

test("fixtures provide a cursor key in both local environment files without printing it", () => {
  const root = mkdtempSync(join(tmpdir(), "hub-c-fixtures-test-"));
  const fixtures = fileURLToPath(
    new URL("../scripts/fixtures.ts", import.meta.url),
  );
  try {
    const run = spawnSync(
      process.execPath,
      ["--experimental-strip-types", fixtures],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 5_000,
      },
    );
    expect(run.status).toBe(0);
    const readFixtureEnv = (name: string) =>
      parseEnv(readFileSync(join(root, name), "utf8"));
    const local = readFixtureEnv(".env");
    const shell = readFixtureEnv(".env.test.local");
    const key = readGraphqlCursorKey(local);
    expect(key.equals(readGraphqlCursorKey(shell))).toBe(true);
    const output = run.stdout + run.stderr;
    expect(output.includes(key.toString("utf8"))).toBe(false);
  } finally {
    rmSync(root, { recursive: true });
  }
});
