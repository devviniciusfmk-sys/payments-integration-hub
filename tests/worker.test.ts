import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Webhook } from "standardwebhooks";
import { expect, test } from "vitest";
import { decision, httpReply } from "../src/worker/policy.ts";
import {
  type Endpoint,
  encryptSecret,
  signedHeaders,
} from "../src/worker/secrets.ts";
import { isPublicAddress, send } from "../src/worker/transport.ts";

const cfg = { maxAttempts: 3, backoffBaseMs: 100, backoffMaxMs: 1000 };
test.each([
  [200, "SUCCEEDED"],
  [299, "SUCCEEDED"],
  [300, "PENDING"],
  [307, "PENDING"],
  [400, "DEAD"],
  [408, "PENDING"],
  [410, "CANCELLED"],
  [429, "PENDING"],
  [500, "PENDING"],
])("classifies HTTP %s as %s", (status, expected) => {
  expect(decision(httpReply(Number(status)), 1, cfg).status).toBe(expected);
});
test("only integer HTTP statuses from 100 through 599 are recorded", () => {
  for (const status of [99, 600, 999, 200.5, NaN])
    expect(httpReply(status)).toEqual({ outcome: "network", httpStatus: null });
  for (const status of [100, 599])
    expect(httpReply(status).httpStatus).toBe(status);
});

test("retry budget, full jitter and both Retry-After formats", () => {
  expect(decision(httpReply(503), 2, cfg, 0, () => 0.5).delay).toBe(100);
  expect(decision(httpReply(429, "123"), 1, cfg).delay).toBe(1000);
  expect(
    decision(httpReply(503, new Date(3000).toUTCString()), 1, cfg, 2250).delay,
  ).toBe(750);
  expect(
    decision({ httpStatus: null, outcome: "timeout" }, 3, cfg).status,
  ).toBe("DEAD");
});
test("both overlapping secrets verify the same bytes with the standard library", () => {
  const keys = {
    encryptionKeys: { v1: randomBytes(32) },
    encryptionActiveKey: "v1",
  };
  const now = new Date(),
    raw = [randomBytes(32), randomBytes(32)];
  const endpoint: Endpoint = {
    _id: "end_test",
    tenantId: "demo",
    version: 1,
    url: "",
    status: "active",
    secrets: raw.map((r, i) =>
      encryptSecret(keys, "demo", "end_test", String(i), r),
    ),
  };
  endpoint.secrets[0].expiresAt = new Date(now.getTime() + 1000);
  const body = '{"amount":"9223372036854775807"}';
  const headers = signedHeaders(keys, endpoint, "msg_test", body, now);
  for (const r of raw)
    expect(
      new Webhook(`whsec_${r.toString("base64")}`).verify(body, headers),
    ).toEqual(JSON.parse(body));
  const after = signedHeaders(
    keys,
    endpoint,
    "msg_test",
    body,
    endpoint.secrets[0].expiresAt,
  );
  expect(after["webhook-signature"].split(" ")).toHaveLength(1);
  expect(() =>
    signedHeaders(
      keys,
      { ...endpoint, tenantId: "other" },
      "msg_test",
      body,
      now,
    ),
  ).toThrow();
});
test("receiver gets exact body and redirect is reported without following it", async () => {
  let hits = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    hits++;
    res.writeHead(body === "payload" ? 307 : 400, { location: "/again" });
    res.end();
  });
  server.listen(0, "localhost");
  await once(server, "listening");
  try {
    const port = (server.address() as AddressInfo).port;
    const url = `http://localhost:${port}`;
    const result = await send(url, {}, "payload", true, 1000);
    expect(result.outcome).toBe("redirect");
    expect(hits).toBe(1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("a local server returning 999 produces a network result without an HTTP status", async () => {
  let hits = 0;
  const server = createServer((_req, res) => {
    hits++;
    res.writeHead(999).end();
  });
  server.listen(0, "localhost");
  await once(server, "listening");
  try {
    const port = (server.address() as AddressInfo).port;
    const reply = await send(
      `http://localhost:${port}`,
      {},
      "payload",
      true,
      1000,
    );
    expect(hits).toBe(1);
    expect(reply).toEqual({ outcome: "network", httpStatus: null });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("an unresponsive local receiver exhausts its time budget", async () => {
  const server = createServer(() => {});
  server.listen(0, "localhost");
  await once(server, "listening");
  try {
    const port = (server.address() as AddressInfo).port;
    const reply = await send(
      `http://localhost:${port}`,
      {},
      "payload",
      true,
      150,
    );
    expect(reply).toEqual({ outcome: "timeout", httpStatus: null });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("reads at most 1024 response bytes even if the receiver keeps streaming", async () => {
  const server = createServer((req, res) => {
    res.writeHead(200, { "x-extra": "header-only" });
    if (req.url === "/short") res.end("olá");
    else if (req.url === "/binary") res.end(Buffer.from([0xff]));
    else res.write(`${"a".repeat(1023)}€${"x".repeat(2048)}`);
  });
  server.listen(0, "localhost");
  await once(server, "listening");
  try {
    const url = `http://localhost:${(server.address() as AddressInfo).port}`;
    for (const [path, snippet] of [
      ["/short", "olá"],
      ["/long", "a".repeat(1023)],
      ["/binary", ""],
    ]) {
      const reply = await send(url + path, {}, "", true, 2000);
      expect(reply.httpStatus).toBe(200);
      expect(reply.responseSnippet ?? "").toBe(snippet);
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("excludes the entire IPv6 documentation prefix from public destinations", () => {
  for (const ip of [
    "2001:db8::",
    "2001:db8:1234::1",
    "2001:db8:ffff:ffff:ffff:ffff:ffff:ffff",
  ])
    expect(isPublicAddress(ip, 6)).toBe(false);
  expect(isPublicAddress("2606:4700:4700::1111", 6)).toBe(true);
});

test.each([
  { status: 200, outcome: "success", mode: "headers" },
  { status: 200, outcome: "success", mode: "stall" },
  { status: 410, outcome: "gone", mode: "stall" },
  { status: 429, outcome: "http_error", mode: "stall" },
  { status: 200, outcome: "success", mode: "drop" },
])("preserves HTTP $status after $mode", async ({ status, outcome, mode }) => {
  let calls = 0;
  const server = createServer((_req, res) => {
    calls++;
    res.writeHead(status, { "retry-after": "7", "content-length": "20" });
    res.flushHeaders();
    if (mode !== "headers") res.write("abc");
    if (mode === "drop") setImmediate(() => res.destroy());
  });
  server.listen(0, "localhost");
  await once(server, "listening");
  try {
    const port = (server.address() as AddressInfo).port;
    const reply = await send(`http://localhost:${port}`, {}, "", true, 250);
    expect(reply).toMatchObject({
      httpStatus: status,
      outcome,
      retryAfter: "7",
    });
    expect(reply.responseSnippet ?? "").toBe(mode === "headers" ? "" : "abc");
    expect(calls).toBe(1);
    if (status === 429)
      expect(decision(reply, 1, { ...cfg, backoffMaxMs: 10000 }).delay).toBe(
        7000,
      );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
