import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { chaosRefusal, readConfig } from "../src/config.ts";
import { mongoTarget } from "../src/db/migrate.ts";

const marker = "super-secret-marker";

test("empty mongodb uri names the variable and hides the value", () => {
  const result = readConfig({ MONGODB_URI: "", STRIPE_FIXTURE_SECRET: marker });
  expect(result.ok).toBe(false);
  if (result.ok) {
    return;
  }
  expect(result.messages.join("\n")).toContain("MONGODB_URI");
  expect(result.messages.join("\n")).not.toContain(marker);
});

test("encryption errors use the fixed phrases", () => {
  const result = readConfig({
    NODE_ENV: "test",
    MONGODB_URI: "mongodb://rs0:27017/hub?replicaSet=rs0",
    MONGODB_DB: "hub",
    ENCRYPTION_KEYS: `v1:${Buffer.from(marker).toString("base64")}`,
    ENCRYPTION_ACTIVE_KEY: "v9",
  });
  expect(result.ok).toBe(false);
  if (result.ok) {
    return;
  }
  expect(result.messages).toContain(
    "ENCRYPTION_KEYS invalid (key ID or length)",
  );
  expect(result.messages).toContain(
    "ENCRYPTION_ACTIVE_KEY is not in ENCRYPTION_KEYS",
  );
  expect(result.messages.join("\n")).not.toContain(marker);
});

test("chaos refuses a host outside the compose service", () => {
  expect(chaosRefusal({})).toBe("chaos mode is disabled");
  expect(
    chaosRefusal({
      CHAOS_ENABLED: "1",
      NODE_ENV: "test",
      COMPOSE_PROJECT_NAME: "hubchaos-abc123",
      MONGODB_URI: "mongodb://127.0.0.1:27017/hub?replicaSet=rs0",
    }),
  ).toBe("URI is outside the chaos environment");
  expect(
    chaosRefusal({
      CHAOS_ENABLED: "1",
      NODE_ENV: "test",
      COMPOSE_PROJECT_NAME: "hubchaos-abc123",
      MONGODB_URI: "mongodb://mongo:27017/hub?replicaSet=rs0",
    }),
  ).toBeNull();
});

test("a key with ignored base64 characters is refused", () => {
  const key = Buffer.alloc(32, 7).toString("base64");
  const noisy = readConfig({
    NODE_ENV: "test",
    MONGODB_URI: "mongodb://rs0:27017/hub?replicaSet=rs0",
    MONGODB_DB: "hub",
    ENCRYPTION_KEYS: `v1:!!!!${key}`,
    ENCRYPTION_ACTIVE_KEY: "v1",
  });
  const bare = readConfig({
    NODE_ENV: "test",
    MONGODB_URI: "mongodb://rs0:27017/hub?replicaSet=rs0",
    MONGODB_DB: "hub",
    ENCRYPTION_KEYS: `v1:${key.slice(0, 43)}`,
    ENCRYPTION_ACTIVE_KEY: "v1",
  });
  expect(noisy.ok).toBe(false);
  expect(bare.ok).toBe(false);
  if (noisy.ok || bare.ok) {
    return;
  }
  expect(noisy.messages).toContain(
    "ENCRYPTION_KEYS invalid (key ID or length)",
  );
  expect(bare.messages).toContain("ENCRYPTION_KEYS invalid (key ID or length)");
  expect(noisy.messages.join("\n")).not.toContain(key);
});

test("a synthetic key of 32 bytes is accepted", () => {
  const dir = mkdtempSync(join(tmpdir(), "hub-auth-"));
  const file = join(dir, "auth.json");
  writeFileSync(
    file,
    JSON.stringify({
      aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: {
        tenantId: "demo-tenant",
        role: "operator",
      },
    }),
  );
  const key = Buffer.alloc(32, 7).toString("base64");
  const env = {
    NODE_ENV: "test",
    MONGODB_URI: "mongodb://rs0:27017/hub?replicaSet=rs0",
    MONGODB_DB: "hub",
    AUTH_TOKENS_FILE: file,
    ENCRYPTION_KEYS: `v1:${key}`,
    ENCRYPTION_ACTIVE_KEY: "v1",
  };
  const result = readConfig(env);
  expect(result.ok && result.config.host).toBe("127.0.0.1");
  expect(result.ok && result.config.telemetryEnabled).toBe(false);
  expect(result.ok && result.config.workerConcurrency).toBe(16);
  expect(result.ok && result.config.workerEndpointConcurrency).toBe(4);
  for (const invalid of ["0", "-1", "1.5", "257"]) {
    expect(readConfig({ ...env, WORKER_CONCURRENCY: invalid }).ok).toBe(false);
  }
  for (const invalid of ["0", "-1", "3"]) {
    expect(
      readConfig({
        ...env,
        WORKER_CONCURRENCY: "2",
        WORKER_ENDPOINT_CONCURRENCY: invalid,
      }).ok,
    ).toBe(false);
  }
  const small = readConfig({ ...env, WORKER_CONCURRENCY: "2" });
  expect(small.ok && small.config.workerEndpointConcurrency).toBe(2);
  for (const flag of ["true", "false"]) {
    const cfg = readConfig({ ...env, HUB_TELEMETRY_ENABLED: flag });
    expect(cfg.ok && cfg.config.telemetryEnabled).toBe(flag === "true");
    expect(cfg.ok).toBe(true);
  }
  for (const flag of ["TRUE", "1", ""]) {
    const cfg = readConfig({ ...env, HUB_TELEMETRY_ENABLED: flag });
    expect(!cfg.ok && cfg.messages).toContain(
      "HUB_TELEMETRY_ENABLED must be true or false",
    );
  }
  const compose = readConfig({ ...env, HOST: "0.0.0.0" });
  expect(compose.ok && compose.config.host).toBe("0.0.0.0");
  const invalid = readConfig({ ...env, HOST: "invalid host" });
  expect(!invalid.ok && invalid.messages).toContain(
    "HOST must be an IP address",
  );
});

test("rejects retired numeric telemetry names even with the current setting", () => {
  for (const number of [0, 5, 123, 555, 999]) {
    const digits = String(number).padStart(3, "0");
    for (const current of [{}, { HUB_TELEMETRY_ENABLED: "true" }]) {
      expect(
        readConfig({ ...current, [`M${digits}_TELEMETRY_ENABLED`]: "" }),
      ).toEqual({
        ok: false,
        messages: [
          "Replace the legacy telemetry setting with HUB_TELEMETRY_ENABLED",
        ],
      });
    }
  }
});

test("ignores third-party telemetry settings and near misses", () => {
  for (const name of [
    "EXTERNAL_TELEMETRY_ENABLED",
    "OTEL_TELEMETRY_ENABLED",
    "DD_TELEMETRY_ENABLED",
    "OTHER_SERVICE_TELEMETRY_ENABLED",
    "M123_OTHER_ENABLED",
    "M123_TELEMETRY_ENABLED_X",
    "M12_TELEMETRY_ENABLED",
    "M1234_TELEMETRY_ENABLED",
    "m123_TELEMETRY_ENABLED",
    "XM123_TELEMETRY_ENABLED",
    "M123_TELEMETRY_ENABLED_EXTRA",
    "Mabc_TELEMETRY_ENABLED",
  ]) {
    expect(readConfig({ [name]: "true" })).toEqual(readConfig({}));
  }
});

test("configuration and migrations require a single directly connected replica set socket", () => {
  const host = "%2Ftmp%2Fdemo%2Fmongo.sock";
  const socket = `mongodb://${host}/?replicaSet=rs0`;
  const error =
    "MONGODB_URI requires a replica set and socket connections require directConnection=true";
  for (const uri of [
    socket,
    `${socket}&directConnection=false`,
    `${socket}&directConnection=1`,
    `${socket}&directConnection=true&directConnection=false`,
    `${socket}&appName=directConnection=true`,
    `${socket}#directConnection=true`,
    `mongodb://${host},%2Ftmp%2Fother.sock/?replicaSet=rs0&directConnection=true`,
    `mongodb://${host}/?replicaSet=&directConnection=true`,
  ]) {
    const result = readConfig({ MONGODB_URI: uri });
    expect(!result.ok && result.messages).toContain(error);
    expect(mongoTarget({ MONGODB_URI: uri })).toEqual({ error });
  }
  for (const uri of [
    `${socket}&directConnection=true`,
    "mongodb://mongo:27017/hub?replicaSet=rs0",
  ]) {
    const result = readConfig({ MONGODB_URI: uri });
    expect(result.ok || !result.messages.includes(error)).toBe(true);
    expect(mongoTarget({ MONGODB_URI: uri })).toEqual({ uri, dbName: "hub" });
  }
});
