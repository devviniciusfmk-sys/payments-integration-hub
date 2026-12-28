import { createHash, randomBytes } from "node:crypto";
import Fastify from "fastify";
import type { Db } from "mongodb";
import { expect } from "vitest";
import type { Config } from "../../src/config.ts";
import { registerGraphql } from "../../src/graphql/routes.ts";

export function graphqlApp(db: Db, override: Partial<Config> = {}) {
  const operator = randomBytes(32).toString("hex");
  const viewer = randomBytes(32).toString("hex");
  const otherTenant = randomBytes(32).toString("hex");
  const hash = (token: string) =>
    createHash("sha256").update(token).digest("hex");
  const app = Fastify();
  const config: Config = {
    nodeEnv: "test",
    host: "127.0.0.1",
    port: 3000,
    mongodbUri: "",
    mongodbDb: "",
    logLevel: "silent",
    maxBodyBytes: 262144,
    deliveryTimeoutMs: 10000,
    workerConcurrency: 16,
    workerEndpointConcurrency: 4,
    leaseMs: 30000,
    maxAttempts: 8,
    backoffBaseMs: 1000,
    backoffMaxMs: 3600000,
    rawPayloadTtlDays: 7,
    idempotencyTtlHours: 24,
    graphqlMaxDepth: 8,
    graphqlMaxCost: 1000,
    telemetryEnabled: false,
    graphqlIntrospection: false,
    allowPrivateDestinations: false,
    authTokensFile: "",
    authTokens: {
      [hash(operator)]: { tenantId: "tenant-a", role: "operator" },
      [hash(viewer)]: { tenantId: "tenant-a", role: "viewer" },
      [hash(otherTenant)]: { tenantId: "tenant-b", role: "operator" },
    },
    encryptionKeys: {},
    encryptionActiveKey: "",
    ...override,
  };
  registerGraphql(app, db, config, randomBytes(32));

  function post(
    query: string,
    variables: Record<string, unknown> = {},
    credential = operator,
  ) {
    return app.inject({
      method: "POST",
      url: "/graphql",
      headers: { authorization: `Bearer ${credential}` },
      payload: { query, variables },
    });
  }

  async function postOverHttp(address: string, query: string) {
    const response = await fetch(`${address}/graphql`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${operator}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ query }),
    });
    expect(response.status).toBe(200);
    return response.json();
  }

  return { app, post, postOverHttp, viewer, otherTenant };
}
