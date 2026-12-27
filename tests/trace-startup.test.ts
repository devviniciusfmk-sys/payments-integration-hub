import { afterEach, expect, test, vi } from "vitest";
import { run } from "../scripts/trace-loopback.ts";
import { readConfig } from "../src/config.ts";
import { createMongoClient } from "../src/db/client.ts";

const { lookup } = vi.hoisted(() => ({
  lookup: vi.fn<() => Promise<{ address: string; family: number }[]>>(),
}));
vi.mock("node:dns/promises", () => ({ lookup }));
vi.mock("../src/config.ts", () => ({ readConfig: vi.fn() }));
vi.mock("../scripts/seed-abe.ts", () => ({
  fixtureDocuments: () => ({ connection: {}, endpoint: {} }),
}));
vi.mock("../src/db/client.ts", () => ({ createMongoClient: vi.fn() }));
vi.mock("../src/db/migrate.ts", () => ({ workerMigrationsReady: () => true }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

test.each([
  "DNS",
  "configuration",
  "operation",
  "database",
  "duplicate",
  "success",
])("isolated seed reports %s", async (stage) => {
  for (const [key, value] of Object.entries({
    NODE_ENV: "test",
    HOST: "127.0.0.1",
    MONGODB_URI:
      "mongodb://127.0.0.1:27017/?replicaSet=rs0&directConnection=true",
    MONGODB_DB: "hub_trace_0123456789abcdef",
    HUB_TELEMETRY_ENABLED: "true",
    ALLOW_PRIVATE_DESTINATIONS: "true",
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
  }))
    vi.stubEnv(key, value);
  const operation = stage === "operation" ? "unknown" : "seed";
  lookup.mockImplementation(async () => {
    if (stage === "DNS") throw new Error("private DNS");
    return [{ address: "127.0.0.1", family: 4 }];
  });
  vi.mocked(readConfig).mockReturnValue(
    stage === "configuration"
      ? { ok: false, messages: ["private config"] }
      : ({ ok: true, config: {} } as ReturnType<typeof readConfig>),
  );
  const close = vi.fn();
  const client = {
    connect: async () => {
      if (stage === "database") throw new Error("private DB");
    },
    db: () => ({
      admin: () => ({
        command: () => ({ setName: "rs0", isWritablePrimary: true }),
      }),
    }),
    withSession: async () => {
      if (stage === "duplicate")
        throw Object.assign(new Error("private document"), { code: 11000 });
    },
    close,
  };
  vi.mocked(createMongoClient).mockReturnValue(
    client as unknown as ReturnType<typeof createMongoClient>,
  );
  if (stage === "success")
    await expect(run(operation)).resolves.toBeUndefined();
  else
    await expect(run(operation)).rejects.toThrow(
      new RegExp(`^Trace fixture refused: ${stage}$`),
    );
  expect(close).toHaveBeenCalledTimes(
    ["database", "duplicate", "success"].includes(stage) ? 1 : 0,
  );
});
