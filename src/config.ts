import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { z } from "zod";
import { mongoUriError, mongoUriOk } from "./db/mongo-uri.ts";

const nodeEnvs = ["development", "test", "production"] as const;
const logLevels = [
  "fatal",
  "error",
  "warn",
  "info",
  "debug",
  "trace",
  "silent",
] as const;
const roles = ["viewer", "operator"] as const;

type NodeEnv = (typeof nodeEnvs)[number];
type LogLevel = (typeof logLevels)[number];
type Role = (typeof roles)[number];

export type Config = {
  nodeEnv: NodeEnv;
  port: number;
  host: string;
  mongodbUri: string;
  mongodbDb: string;
  logLevel: LogLevel;
  maxBodyBytes: number;
  deliveryTimeoutMs: number;
  workerConcurrency: number;
  workerEndpointConcurrency: number;
  leaseMs: number;
  maxAttempts: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  rawPayloadTtlDays: number;
  idempotencyTtlHours: number;
  graphqlMaxDepth: number;
  graphqlMaxCost: number;
  graphqlIntrospection: boolean;
  allowPrivateDestinations: boolean;
  authTokensFile: string;
  authTokens: Record<string, { tenantId: string; role: Role }>;
  encryptionKeys: Record<string, Buffer>;
  encryptionActiveKey: string;
  telemetryEnabled: boolean;
  otelExporterOtlpEndpoint?: string;
};

export type ReadResult =
  { ok: true; config: Config } | { ok: false; messages: string[] };

const shape = z
  .object({
    NODE_ENV: z.string().optional(),
    PORT: z.string().optional(),
    HOST: z.string().optional(),
    MONGODB_URI: z.string().optional(),
    MONGODB_DB: z.string().optional(),
    LOG_LEVEL: z.string().optional(),
    MAX_BODY_BYTES: z.string().optional(),
    DELIVERY_TIMEOUT_MS: z.string().optional(),
    WORKER_CONCURRENCY: z.string().optional(),
    WORKER_ENDPOINT_CONCURRENCY: z.string().optional(),
    LEASE_MS: z.string().optional(),
    MAX_ATTEMPTS: z.string().optional(),
    BACKOFF_BASE_MS: z.string().optional(),
    BACKOFF_MAX_MS: z.string().optional(),
    RAW_PAYLOAD_TTL_DAYS: z.string().optional(),
    IDEMPOTENCY_TTL_HOURS: z.string().optional(),
    GRAPHQL_MAX_DEPTH: z.string().optional(),
    GRAPHQL_MAX_COST: z.string().optional(),
    GRAPHQL_INTROSPECTION: z.string().optional(),
    ALLOW_PRIVATE_DESTINATIONS: z.string().optional(),
    AUTH_TOKENS_FILE: z.string().optional(),
    ENCRYPTION_KEYS: z.string().optional(),
    ENCRYPTION_ACTIVE_KEY: z.string().optional(),
    HUB_TELEMETRY_ENABLED: z.string().optional(),
    OTEL_EXPORTER_OTLP_ENDPOINT: z.string().optional(),
  })
  .strip();

const signingName =
  /^(?:STRIPE_FIXTURE_SECRET|ADYEN_FIXTURE_HMAC_KEY|PAYPAL_FIXTURE_[A-Z0-9_]+|ENDPOINT_SECRET_[A-Z0-9_]+)$/;

function readInt(
  raw: string | undefined,
  fallback: number | undefined,
  min: number,
  max: number,
): number | "invalid" {
  if (raw === undefined) {
    return fallback === undefined ? "invalid" : fallback;
  }
  if (!/^\d+$/.test(raw)) {
    return "invalid";
  }
  const value = Number(raw);
  if (value < min || value > max) {
    return "invalid";
  }
  return value;
}

function parseKeys(
  raw: string | undefined,
): Record<string, Buffer> | "invalid" {
  if (!raw) {
    return "invalid";
  }
  const parts = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length < 1 || parts.length > 3) {
    return "invalid";
  }
  const keys: Record<string, Buffer> = {};
  for (const part of parts) {
    const sep = part.indexOf(":");
    if (sep <= 0) {
      return "invalid";
    }
    const id = part.slice(0, sep);
    const encoded = part.slice(sep + 1);
    if (!/^v[0-9]{1,4}$/.test(id) || Object.hasOwn(keys, id)) {
      return "invalid";
    }
    if (!/^[A-Za-z0-9+/]{43}=$/.test(encoded)) {
      return "invalid";
    }
    const buf = Buffer.from(encoded, "base64");
    if (buf.length !== 32 || buf.toString("base64") !== encoded) {
      return "invalid";
    }
    keys[id] = buf;
  }
  return keys;
}

function loadAuth(
  file: string | undefined,
): Record<string, { tenantId: string; role: Role }> | "missing" | "invalid" {
  if (!file) {
    return "missing";
  }
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return "missing";
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return "invalid";
  }
  if (json === null || typeof json !== "object" || Array.isArray(json)) {
    return "invalid";
  }
  const tokens: Record<string, { tenantId: string; role: Role }> = {};
  for (const [hash, value] of Object.entries(json)) {
    if (!/^[a-f0-9]{64}$/.test(hash)) {
      return "invalid";
    }
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      return "invalid";
    }
    const row = value as { tenantId?: unknown; role?: unknown };
    if (
      typeof row.tenantId !== "string" ||
      !/^[a-z0-9][a-z0-9-]{2,39}$/.test(row.tenantId)
    ) {
      return "invalid";
    }
    if (row.role !== "viewer" && row.role !== "operator") {
      return "invalid";
    }
    tokens[hash] = { tenantId: row.tenantId, role: row.role };
  }
  if (Object.keys(tokens).length === 0) {
    return "invalid";
  }
  return tokens;
}

export function readConfig(env: NodeJS.ProcessEnv): ReadResult {
  if (
    Object.keys(env).some((name) => /^M[0-9]{3}_TELEMETRY_ENABLED$/.test(name))
  ) {
    return {
      ok: false,
      messages: [
        "Replace the legacy telemetry setting with HUB_TELEMETRY_ENABLED",
      ],
    };
  }
  const parsed = shape.safeParse(env);
  if (!parsed.success) {
    return { ok: false, messages: ["invalid configuration"] };
  }
  const data = parsed.data;
  const messages: string[] = [];

  let nodeEnv: NodeEnv | undefined;
  if (
    data.NODE_ENV === "development" ||
    data.NODE_ENV === "test" ||
    data.NODE_ENV === "production"
  ) {
    nodeEnv = data.NODE_ENV;
  } else {
    messages.push("NODE_ENV is invalid");
  }

  const host = data.HOST ?? "127.0.0.1";
  if (!isIP(host)) messages.push("HOST must be an IP address");

  const port = readInt(data.PORT, 3000, 1024, 65535);
  if (port === "invalid") {
    messages.push("PORT must be between 1024 and 65535");
  }
  if (!mongoUriOk(data.MONGODB_URI)) {
    messages.push(mongoUriError);
  }
  if (!data.MONGODB_DB || !/^[a-z][a-z0-9_]{0,38}$/.test(data.MONGODB_DB)) {
    messages.push("MONGODB_DB is invalid");
  }

  const logLevel = data.LOG_LEVEL ?? "info";
  if (!logLevels.includes(logLevel as LogLevel)) {
    messages.push("LOG_LEVEL is invalid");
  }

  const maxBodyBytes = readInt(data.MAX_BODY_BYTES, 262144, 1024, 1048576);
  if (maxBodyBytes === "invalid") {
    messages.push("MAX_BODY_BYTES out of range");
  }
  const deliveryTimeoutMs = readInt(
    data.DELIVERY_TIMEOUT_MS,
    10000,
    1000,
    30000,
  );
  if (deliveryTimeoutMs === "invalid") {
    messages.push("DELIVERY_TIMEOUT_MS out of range");
  }
  const workerConcurrency = readInt(data.WORKER_CONCURRENCY, 16, 1, 256);
  const capacity = workerConcurrency === "invalid" ? 16 : workerConcurrency;
  const workerEndpointConcurrency = readInt(
    data.WORKER_ENDPOINT_CONCURRENCY,
    Math.min(4, capacity),
    1,
    capacity,
  );
  if (workerConcurrency === "invalid")
    messages.push("WORKER_CONCURRENCY must be between 1 and 256");
  if (workerEndpointConcurrency === "invalid")
    messages.push(
      "WORKER_ENDPOINT_CONCURRENCY must be between 1 and WORKER_CONCURRENCY",
    );
  const leaseMs = readInt(data.LEASE_MS, 30000, 1, 300000);
  if (leaseMs === "invalid") {
    messages.push(
      "LEASE_MS must exceed the delivery timeout by at least 5 seconds",
    );
  } else if (
    typeof deliveryTimeoutMs === "number" &&
    (leaseMs < deliveryTimeoutMs + 5000 || leaseMs > 300000)
  ) {
    messages.push(
      "LEASE_MS must exceed the delivery timeout by at least 5 seconds",
    );
  }

  const maxAttempts = readInt(data.MAX_ATTEMPTS, 8, 1, 20);
  if (maxAttempts === "invalid") {
    messages.push("MAX_ATTEMPTS out of range");
  }
  const backoffBaseMs = readInt(data.BACKOFF_BASE_MS, 1000, 100, 60000);
  const backoffMaxMs = readInt(data.BACKOFF_MAX_MS, 3600000, 100, 86400000);
  if (
    backoffBaseMs === "invalid" ||
    backoffMaxMs === "invalid" ||
    (typeof backoffBaseMs === "number" &&
      typeof backoffMaxMs === "number" &&
      backoffMaxMs < backoffBaseMs)
  ) {
    messages.push("BACKOFF_BASE_MS/BACKOFF_MAX_MS invalid backoff");
  }

  const rawPayloadTtlDays = readInt(data.RAW_PAYLOAD_TTL_DAYS, 7, 1, 30);
  if (rawPayloadTtlDays === "invalid") {
    messages.push("RAW_PAYLOAD_TTL_DAYS TTL out of range");
  }
  const idempotencyTtlHours = readInt(data.IDEMPOTENCY_TTL_HOURS, 24, 1, 168);
  if (idempotencyTtlHours === "invalid") {
    messages.push("IDEMPOTENCY_TTL_HOURS TTL out of range");
  }
  const graphqlMaxDepth = readInt(data.GRAPHQL_MAX_DEPTH, 8, 2, 15);
  if (graphqlMaxDepth === "invalid") {
    messages.push("GRAPHQL_MAX_DEPTH invalid limit");
  }
  const graphqlMaxCost = readInt(data.GRAPHQL_MAX_COST, 1000, 100, 10000);
  if (graphqlMaxCost === "invalid") {
    messages.push("GRAPHQL_MAX_COST invalid limit");
  }

  let graphqlIntrospection = false;
  if (
    data.GRAPHQL_INTROSPECTION === undefined ||
    data.GRAPHQL_INTROSPECTION === "false"
  ) {
    graphqlIntrospection = false;
  } else if (data.GRAPHQL_INTROSPECTION === "true") {
    if (nodeEnv === "production") {
      messages.push(
        "GRAPHQL_INTROSPECTION introspection is forbidden in production",
      );
    } else {
      graphqlIntrospection = true;
    }
  } else {
    messages.push("GRAPHQL_INTROSPECTION is invalid");
  }

  let allowPrivateDestinations = false;
  if (
    data.ALLOW_PRIVATE_DESTINATIONS === undefined ||
    data.ALLOW_PRIVATE_DESTINATIONS === "false"
  ) {
    allowPrivateDestinations = false;
  } else if (data.ALLOW_PRIVATE_DESTINATIONS === "true") {
    if (nodeEnv === "development" || nodeEnv === "test") {
      allowPrivateDestinations = true;
    } else {
      messages.push(
        "ALLOW_PRIVATE_DESTINATIONS private destinations are forbidden",
      );
    }
  } else {
    messages.push("ALLOW_PRIVATE_DESTINATIONS is invalid");
  }

  const auth = loadAuth(data.AUTH_TOKENS_FILE);
  if (auth === "missing") {
    messages.push("AUTH_TOKENS_FILE is missing");
  } else if (auth === "invalid") {
    messages.push("AUTH_TOKENS_FILE is invalid");
  }

  const encryptionKeys = parseKeys(data.ENCRYPTION_KEYS);
  if (encryptionKeys === "invalid") {
    messages.push("ENCRYPTION_KEYS invalid (key ID or length)");
  }
  if (
    encryptionKeys === "invalid" ||
    !data.ENCRYPTION_ACTIVE_KEY ||
    !Object.hasOwn(encryptionKeys, data.ENCRYPTION_ACTIVE_KEY)
  ) {
    messages.push("ENCRYPTION_ACTIVE_KEY is not in ENCRYPTION_KEYS");
  }

  const telemetryFlag = data.HUB_TELEMETRY_ENABLED ?? "false";
  if (telemetryFlag !== "true" && telemetryFlag !== "false")
    messages.push("HUB_TELEMETRY_ENABLED must be true or false");
  let otel: string | undefined;
  if (data.OTEL_EXPORTER_OTLP_ENDPOINT !== undefined) {
    try {
      const url = new URL(data.OTEL_EXPORTER_OTLP_ENDPOINT);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        messages.push("OTEL_EXPORTER_OTLP_ENDPOINT invalid URL");
      } else {
        otel = data.OTEL_EXPORTER_OTLP_ENDPOINT;
      }
    } catch {
      messages.push("OTEL_EXPORTER_OTLP_ENDPOINT invalid URL");
    }
  }

  for (const [name, value] of Object.entries(env)) {
    if (!value || !signingName.test(name)) {
      continue;
    }
    if (Buffer.byteLength(value) < 32) {
      messages.push(`secret ${name} missing or too short`);
    }
  }

  if (
    messages.length > 0 ||
    nodeEnv === undefined ||
    typeof port !== "number" ||
    !data.MONGODB_URI ||
    !data.MONGODB_DB ||
    typeof maxBodyBytes !== "number" ||
    typeof deliveryTimeoutMs !== "number" ||
    typeof workerConcurrency !== "number" ||
    typeof workerEndpointConcurrency !== "number" ||
    typeof leaseMs !== "number" ||
    typeof maxAttempts !== "number" ||
    typeof backoffBaseMs !== "number" ||
    typeof backoffMaxMs !== "number" ||
    typeof rawPayloadTtlDays !== "number" ||
    typeof idempotencyTtlHours !== "number" ||
    typeof graphqlMaxDepth !== "number" ||
    typeof graphqlMaxCost !== "number" ||
    auth === "missing" ||
    auth === "invalid" ||
    encryptionKeys === "invalid" ||
    !data.ENCRYPTION_ACTIVE_KEY
  ) {
    return { ok: false, messages };
  }

  return {
    ok: true,
    config: {
      nodeEnv,
      port,
      host,
      mongodbUri: data.MONGODB_URI,
      mongodbDb: data.MONGODB_DB,
      logLevel: logLevel as LogLevel,
      maxBodyBytes,
      deliveryTimeoutMs,
      workerConcurrency,
      workerEndpointConcurrency,
      leaseMs,
      maxAttempts,
      backoffBaseMs,
      backoffMaxMs,
      rawPayloadTtlDays,
      idempotencyTtlHours,
      graphqlMaxDepth,
      graphqlMaxCost,
      graphqlIntrospection,
      allowPrivateDestinations,
      authTokensFile: data.AUTH_TOKENS_FILE ?? "",
      authTokens: auth,
      encryptionKeys,
      encryptionActiveKey: data.ENCRYPTION_ACTIVE_KEY,
      telemetryEnabled: telemetryFlag === "true",
      ...(otel ? { otelExporterOtlpEndpoint: otel } : {}),
    },
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = readConfig(env);
  if (!result.ok) {
    console.error(result.messages.join("\n"));
    process.exit(1);
  }
  return result.config;
}

export function chaosRefusal(env: NodeJS.ProcessEnv): string | null {
  if (env.CHAOS_ENABLED !== "1" || env.NODE_ENV !== "test") {
    return "chaos mode is disabled";
  }
  if (!/^hubchaos-[a-z0-9]{6,32}$/.test(env.COMPOSE_PROJECT_NAME ?? "")) {
    return "invalid chaos project name";
  }
  const host = mongoHost(env.MONGODB_URI ?? "");
  if (host !== "mongo") {
    return "URI is outside the chaos environment";
  }
  return null;
}

function mongoHost(uri: string): string | null {
  try {
    const normalized = uri.replace(/^mongodb(\+srv)?:\/\//, "http://");
    return new URL(normalized).hostname;
  } catch {
    return null;
  }
}

export function readGraphqlCursorKey(env: NodeJS.ProcessEnv): Buffer {
  const key = Buffer.from(env.CURSOR_HMAC_SECRET ?? "", "utf8");
  if (key.length < 32) {
    throw new Error("secret CURSOR_HMAC_SECRET missing or too short");
  }
  return key;
}
