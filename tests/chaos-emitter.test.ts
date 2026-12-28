import { expect, test } from "vitest";
import { emitEvents, eventId } from "../scripts/chaos/emitter.ts";

test("emits distinct Stripe IDs and respects bounded Retry-After", async () => {
  const ids: string[] = [];
  const waits: number[] = [];
  let calls = 0;
  const request: typeof fetch = async (_url, init) => {
    calls++;
    if (calls === 1)
      return new Response(null, {
        status: 429,
        headers: { "Retry-After": "2" },
      });
    ids.push(JSON.parse(String(init?.body)).id);
    return new Response(null, { status: 200 });
  };
  await emitEvents({
    runId: "a".repeat(24),
    secret: "x".repeat(32),
    request,
    sleep: async (ms) => {
      waits.push(ms);
    },
  });
  expect(waits).toEqual([2000]);
  expect(new Set(ids).size).toBe(1000);
  expect(ids.every((id) => /^evt_[A-Za-z0-9]{8,}$/.test(id))).toBe(true);
  expect(() => eventId("invalid", 0)).toThrow();
});

test("rejects an unbounded retry delay", async () => {
  const request: typeof fetch = async () =>
    new Response(null, { status: 429, headers: { "Retry-After": "31" } });
  await expect(
    emitEvents({
      runId: "a".repeat(24),
      secret: "x".repeat(32),
      request,
      sleep: async () => {},
    }),
  ).rejects.toThrow("invalid Retry-After");
});

test.each(["503", "network"])(
  "retries %s with the same event and bounded attempts",
  async (failure) => {
    const bodies: string[] = [];
    let calls = 0;
    const request: typeof fetch = async (_url, init) => {
      calls++;
      if (calls <= 2) {
        bodies.push(String(init?.body));
        if (failure === "network") throw new TypeError("network");
        return new Response(null, { status: 503 });
      }
      if (calls === 3) bodies.push(String(init?.body));
      return new Response(null, { status: 200 });
    };
    await emitEvents({
      runId: "a".repeat(24),
      secret: "x".repeat(32),
      request,
      sleep: async () => {},
      maxRetries: 2,
    });
    expect(new Set(bodies).size).toBe(1);
    expect(calls).toBe(1002);
  },
);

test.each(["503", "network"])(
  "fails after the %s retry budget",
  async (failure) => {
    let calls = 0;
    const request: typeof fetch = async () => {
      calls++;
      if (failure === "network") throw new TypeError("network");
      return new Response(null, { status: 503 });
    };
    await expect(
      emitEvents({
        runId: "a".repeat(24),
        secret: "x".repeat(32),
        request,
        sleep: async () => {},
        maxRetries: 2,
      }),
    ).rejects.toThrow();
    expect(calls).toBe(3);
  },
);
