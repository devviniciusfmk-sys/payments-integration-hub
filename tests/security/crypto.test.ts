import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Binary, BSON } from "mongodb";
import { expect, test } from "vitest";
import { createMongoClient } from "../../src/db/client.ts";
import {
  decryptSecret,
  type Endpoint,
  encryptSecret,
} from "../../src/worker/secrets.ts";

const keys = {
  encryptionActiveKey: "v1",
  encryptionKeys: { v1: randomBytes(32) },
};
test("encrypts the raw webhook key with a fresh IV", () => {
  const raw = randomBytes(32);
  const seal = () => encryptSecret(keys, "tenant", "endpoint", "first", raw);
  const item = seal();
  expect(Buffer.from(item.iv.value()).equals(seal().iv.value())).toBe(false);
  expect(Buffer.from(item.ciphertext.value()).equals(raw)).toBe(false);
  expect(decryptSecret(keys, "tenant", "endpoint", item).equals(raw)).toBe(
    true,
  );
});
test.each(["tag", "ciphertext"] as const)("rejects changed %s", (field) => {
  const item = encryptSecret(
    keys,
    "tenant",
    "endpoint",
    "first",
    randomBytes(32),
  );
  const bytes = Buffer.from(item[field].value());
  bytes[0] ^= 1;
  expect(() =>
    decryptSecret(keys, "tenant", "endpoint", {
      ...item,
      [field]: new Binary(bytes),
    }),
  ).toThrow();
});
test("missing key version is reported without the secret", () => {
  const item = encryptSecret(
    keys,
    "tenant",
    "endpoint",
    "old",
    randomBytes(32),
  );
  expect(() =>
    decryptSecret({ ...keys, encryptionKeys: {} }, "tenant", "endpoint", item),
  ).toThrow(/^Encryption key version unavailable$/);
});

test("requires a 16-byte authentication tag", () => {
  const item = encryptSecret(
    keys,
    "tenant",
    "endpoint",
    "first",
    randomBytes(32),
  );
  expect(item.tag.value().length).toBe(16);
  for (const length of [0, 4, 12, 15, 17]) {
    expect(() =>
      decryptSecret(keys, "tenant", "endpoint", {
        ...item,
        tag: new Binary(Buffer.alloc(length)),
      }),
    ).toThrow(/^Invalid authentication tag length$/);
  }
  expect(() =>
    decryptSecret(keys, "tenant", "endpoint", {
      ...item,
      tag: new Binary(item.tag.value().subarray(0, 15)),
    }),
  ).toThrow();
});

test("binds the secret to tenant, endpoint and secret ID", () => {
  const item = encryptSecret(
    keys,
    "tenant",
    "endpoint",
    "first",
    randomBytes(32),
  );
  for (const [tenant, endpoint, id] of [
    ["other", "endpoint", "first"],
    ["tenant", "other", "first"],
    ["tenant", "endpoint", "other"],
  ])
    expect(() =>
      decryptSecret(keys, tenant, endpoint, { ...item, id }),
    ).toThrow();
});

test("uses distinct 12-byte IVs across 10000 encryptions", () => {
  const raw = randomBytes(32);
  const ivs = new Set<string>();
  for (let i = 0; i < 10000; i++) {
    const iv = encryptSecret(
      keys,
      "tenant",
      "endpoint",
      "first",
      raw,
    ).iv.value();
    expect(iv.length).toBe(12);
    ivs.add(Buffer.from(iv).toString("hex"));
  }
  expect(ivs.size).toBe(10000);
});

test.skipIf(!process.env.WORKER_TEST_URI)(
  "rotation CLI twice leaves all secrets readable, with no plaintext in Mongo or command output",
  async () => {
    const uri = process.env.WORKER_TEST_URI ?? "";
    expect(/^mongodb:\/\/(?:127\.0\.0\.1|localhost|rs0):\d+\//.test(uri)).toBe(
      true,
    );
    const client = createMongoClient(uri);
    const db = client.db(`b_crypto_${randomBytes(10).toString("hex")}`);
    const endpoints = db.collection<Endpoint>("endpoints");
    const dir = await mkdtemp(join(tmpdir(), "hub-b-"));
    const v2 = randomBytes(32);
    const raw = [randomBytes(32), randomBytes(48)];
    const env = {
      NODE_ENV: "test",
      MONGODB_URI: uri,
      MONGODB_DB: db.databaseName,
      AUTH_TOKENS_FILE: join(dir, "auth.json"),
      ENCRYPTION_ACTIVE_KEY: "v2",
      ENCRYPTION_KEYS:
        "v1:" +
        keys.encryptionKeys.v1.toString("base64") +
        ",v2:" +
        v2.toString("base64"),
    };
    const markers = [...raw, keys.encryptionKeys.v1, v2].flatMap((buf) => [
      buf,
      Buffer.from(buf.toString("base64")),
      Buffer.from(buf.toString("hex")),
    ]);
    const checkBytes = (bytes: Buffer) =>
      expect(markers.some((marker) => bytes.includes(marker))).toBe(false);
    async function checkDatabase() {
      for (const { name } of await db.listCollections().toArray())
        for await (const doc of db.collection(name).find())
          checkBytes(Buffer.from(BSON.serialize(doc)));
    }
    try {
      await writeFile(
        env.AUTH_TOKENS_FILE,
        JSON.stringify({
          ["0".repeat(64)]: { tenantId: "demo", role: "viewer" },
        }),
      );
      await endpoints.insertOne({
        _id: "end_test",
        tenantId: "demo",
        url: "",
        status: "active",
        version: 1,
        secrets: raw.map((bytes, i) =>
          encryptSecret(keys, "demo", "end_test", String(i), bytes),
        ),
      });
      await checkDatabase();
      for (const changed of [1, 0]) {
        const run = spawnSync(process.execPath, ["scripts/rotate-keys.ts"], {
          env,
          timeout: 10000,
        });
        expect(run.status).toBe(0);
        checkBytes(run.stdout);
        checkBytes(run.stderr);
        expect(JSON.parse(run.stdout.toString())).toEqual({
          changed,
          remaining: 0,
        });
        expect(
          await endpoints.countDocuments({ "secrets.keyVersion": "v1" }),
        ).toBe(0);
        const row = await endpoints.findOne({ _id: "end_test" });
        expect(row?.secrets.length).toBe(2);
        for (const [i, item] of (row?.secrets ?? []).entries())
          expect(
            decryptSecret(
              { encryptionActiveKey: "v2", encryptionKeys: { v2 } },
              "demo",
              "end_test",
              item,
            ).equals(raw[i]),
          ).toBe(true);
        await checkDatabase();
      }
    } finally {
      try {
        await db.dropDatabase();
      } finally {
        await client.close();
        await rm(dir, { recursive: true, force: true });
      }
    }
  },
  30000,
);
