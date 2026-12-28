import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { request } from "node:http";
import { Webhook } from "standardwebhooks";
import { afterEach, expect, test } from "vitest";
import { createReceiver, type Outcome } from "../../src/simulators/receiver.ts";
import { receiverScriptFromEnv } from "../../src/simulators/receiver-script.ts";

const secret = `whsec_${randomBytes(32).toString("base64")}`;
const id = `msg_${"1".repeat(24)}`;
const otherId = `msg_${"2".repeat(24)}`;
let active: ReturnType<typeof createReceiver> | undefined;

async function listen(script: Outcome[]) {
  const receiver = createReceiver(secret, script);
  active = receiver;
  receiver.server.listen(0, "127.0.0.1");
  await once(receiver.server, "listening");
  const address = receiver.server.address();
  if (!address || typeof address === "string") throw new Error("missing port");
  const url = `http://127.0.0.1:${address.port}/webhook`;
  async function send(body = "{}", messageId = id, signed = true) {
    const now = new Date();
    return fetch(url, {
      method: "POST",
      headers: {
        "webhook-id": messageId,
        "webhook-timestamp": String(Math.floor(now.getTime() / 1000)),
        "webhook-signature": signed
          ? new Webhook(secret).sign(messageId, now, body)
          : "",
      },
      redirect: "manual",
      body,
    });
  }
  return { url, send, received: receiver.received };
}

afterEach(async () => {
  if (active) {
    const { server } = active;
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
    active = undefined;
  }
});

test("invalid ID and signature do not advance valid delivery attempts", async () => {
  const { send, received } = await listen([{ status: 500 }, { status: 410 }]);
  expect((await send("{}", "invalid")).status).toBe(400);
  expect((await send("{}", id, false)).status).toBe(401);
  expect((await send()).status).toBe(500);
  expect((await send()).status).toBe(410);
  expect((await send("{}", otherId)).status).toBe(500);
  expect((await send()).status).toBe(410);
  expect(received.map((r) => r.signatureValid)).toEqual([
    false,
    false,
    true,
    true,
    true,
    true,
  ]);
});

test("an unfinished oversized request is rejected immediately and leaves its step available", async () => {
  const { url, send, received } = await listen([
    { status: 202 },
    { status: 204 },
  ]);
  const bytes = 262144;
  const status = await new Promise<number | undefined>((resolve, reject) => {
    const req = request(
      url,
      { method: "POST", headers: { "webhook-id": id } },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on("error", reject);
    req.setTimeout(2000, () =>
      req.destroy(new Error("expected 413 before upload end")),
    );
    req.write(Buffer.alloc(bytes + 1));
  });
  expect(status).toBe(413);
  expect(received[0]).toMatchObject({
    status: 413,
    bodyBytes: bytes + 1,
    bodySha256: null,
  });
  expect((await send("x".repeat(bytes))).status).toBe(202);
  expect(received[1]).toMatchObject({
    status: 202,
    bodyBytes: bytes,
    bodySha256: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
});

test("scripted Retry-After, redirect, delay and reset reach the HTTP client", async () => {
  const date = "Wed, 21 Oct 2026 07:28:00 GMT";
  const target = "http://127.0.0.1/webhook";
  const { send, received } = await listen(
    receiverScriptFromEnv(
      JSON.stringify([
        { status: 429, headers: { "Retry-After": "5" } },
        { status: 429, headers: { "Retry-After": date } },
        { redirect: target },
        { delayMs: 50 },
        { reset: true },
        { status: 204 },
      ]),
    ),
  );
  for (const value of ["5", date]) {
    const res = await send();
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe(value);
  }
  const redirect = await send();
  expect(redirect.status).toBe(302);
  expect(redirect.headers.get("location")).toBe(target);
  const start = performance.now();
  expect((await send()).status).toBe(200);
  expect(performance.now() - start).toBeGreaterThanOrEqual(45);
  await expect(send()).rejects.toThrow();
  expect(received.at(-1)?.status).toBe(0);
  expect((await send()).status).toBe(204);
});

test("absent script uses 200 and malformed JSON is rejected", () => {
  expect(receiverScriptFromEnv(undefined)).toEqual([{ status: 200 }]);
  expect(() => receiverScriptFromEnv("")).toThrow();
});

test.each([
  "[]",
  "null",
  "{}",
  "[null]",
  "[{}]",
  '[{"status":100}]',
  '[{"status":199}]',
  '[{"status":600}]',
  '[{"status":200.5}]',
  '[{"status":200,"delayMs":1}]',
  '[{"reset":false}]',
  '[{"delayMs":-1}]',
  '[{"delayMs":60001}]',
  '[{"redirect":"relative"}]',
  '[{"status":429,"headers":{"Retry-After":"soon"}}]',
  '[{"status":429,"headers":{"Connection":"close"}}]',
])("rejects invalid script %s", (raw) => {
  expect(() => receiverScriptFromEnv(raw)).toThrow();
  expect(() => createReceiver(secret, JSON.parse(raw))).toThrow();
});
