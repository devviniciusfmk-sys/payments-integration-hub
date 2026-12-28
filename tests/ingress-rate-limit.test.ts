import Fastify from "fastify";
import type { Db } from "mongodb";
import { expect, test, vi } from "vitest";
import { webhookRoutes } from "../src/ingress/http.ts";
import { webhookRateLimit } from "../src/ingress/rate-limit.ts";

test("enforces separate source and listener budgets and refills them", () => {
  let now = 0;
  const admit = webhookRateLimit(() => now);
  for (let source = 0; source < 10; source++) {
    for (let request = 0; request < 600; request++)
      expect(admit(String(source))).toBe(0);
    expect(admit(String(source))).toBe(1);
  }
  expect(admit("other")).toBe(1);
  now = 100;
  expect(admit("0")).toBe(0);
  expect(admit("0")).toBe(1);
  now += 60000;
  expect(admit("0")).toBe(0);
});

test("bounds retained addresses and makes space after idle time", () => {
  let now = 0;
  const admit = webhookRateLimit(() => now);
  for (let i = 0; i < 4096; i++) expect(admit(String(i))).toBe(0);
  expect(admit("new")).toBe(0);
  for (let i = 4097; i < 6000; i++) expect(admit(String(i))).toBe(0);
  expect(admit("newer")).toBe(1);
  now = 60000;
  expect(admit("new")).toBe(0);
});

test("maps IPv4 aliases and shares each IPv6 /64 budget", () => {
  const admit = webhookRateLimit(() => 0);
  for (let i = 0; i < 600; i++) {
    expect(admit("192.0.2.1")).toBe(0);
    expect(admit("2001:db8:1:7::1")).toBe(0);
    expect(admit("::1")).toBe(0);
  }
  expect(admit("::ffff:192.0.2.1")).toBe(1);
  expect(admit("::ffff:c000:201")).toBe(1);
  expect(admit("2001:0DB8:0001:0007:abcd::1")).toBe(1);
  expect(admit("2001:db8:1:8::1")).toBe(0);
  expect(admit("::3")).toBe(1);
  expect(admit("0:0:0:1::3")).toBe(0);
});

test("uses the socket peer and rejects excess traffic before the database", async () => {
  const app = Fastify({ trustProxy: true });
  let reads = 0;
  const db = {
    collection: () => ({
      findOne: async () => {
        reads++;
        return null;
      },
    }),
  } as unknown as Db;
  try {
    await app.register(webhookRoutes, { db, maxBodyBytes: 256 });
    const request = (i: number) =>
      app.inject({
        method: "POST",
        url: "/webhooks/con_0123456789abcdef",
        remoteAddress: "127.0.0.1",
        headers: {
          "x-forwarded-for": `192.0.2.${i % 128}`,
          "content-type": "application/json",
        },
        payload: "{}",
      });
    // Keep admissions deterministic without depending on host speed.
    const time = vi
      .spyOn(performance, "now")
      .mockReturnValue(performance.now());
    try {
      for (let i = 0; i < 600; i++)
        expect((await request(i)).statusCode).toBe(404);
      const limited = await request(600);
      expect(limited.statusCode).toBe(429);
      expect(limited.json()).toEqual({ error: "rate_limited" });
      expect(limited.headers["retry-after"]).toBe("1");
      expect(reads).toBe(600);
    } finally {
      time.mockRestore();
    }
  } finally {
    await app.close();
  }
});
