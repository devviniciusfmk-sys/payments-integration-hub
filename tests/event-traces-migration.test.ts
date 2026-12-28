import type { Db } from "mongodb";
import { expect, test, vi } from "vitest";
import { up } from "../migrations/0700-event-traces.ts";
import { migrationChecksum, workerMigrationsReady } from "../src/db/migrate.ts";

test("trace schema is strict on creation and reapplication and rejects TTL", async () => {
  const hasNext = vi.fn().mockResolvedValue(false);
  const indexes = vi.fn().mockResolvedValue([]);
  const createCollection = vi.fn();
  const command = vi.fn();
  const db = {
    listCollections: () => ({ hasNext }),
    collection: () => ({ indexes }),
    createCollection,
    command,
  } as unknown as Db;
  await up(db);
  const [name, options] = createCollection.mock.calls[0];
  expect(name).toBe("event_traces");
  expect(options.validator.$jsonSchema).toMatchObject({
    additionalProperties: false,
    required: ["_id", "tenantId", "traceparent"],
  });
  hasNext.mockResolvedValue(true);
  await up(db);
  expect(command).toHaveBeenCalledWith({ collMod: name, ...options });
  indexes.mockResolvedValue([{ expireAfterSeconds: 0 }]);
  await expect(up(db)).rejects.toThrow("TTL");
  expect(command).toHaveBeenCalledTimes(1);
});

test("readiness requires the checksum of the trace migration", async () => {
  const countDocuments = vi.fn().mockResolvedValue(5);
  const db = { collection: () => ({ countDocuments }) } as unknown as Db;
  expect(await workerMigrationsReady(db)).toBe(false);
  expect(countDocuments.mock.calls[0][0].$or).toContainEqual({
    _id: 700,
    checksum: migrationChecksum("0700-event-traces"),
  });
  countDocuments.mockResolvedValue(6);
  expect(await workerMigrationsReady(db)).toBe(true);
});
