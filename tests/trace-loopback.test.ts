import { randomBytes } from "node:crypto";
import { Webhook } from "standardwebhooks";
import { expect, test } from "vitest";
import { checkTarget } from "../scripts/trace-loopback.ts";
import { receiver } from "./fixtures/e10-receiver.ts";

const fixture = {
  NODE_ENV: "test",
  HOST: "127.0.0.1",
  MONGODB_URI:
    "mongodb://127.0.0.1:27017/?replicaSet=rs0&directConnection=true",
  MONGODB_DB: "hub_trace_0123456789abcdef",
  HUB_TELEMETRY_ENABLED: "true",
  ALLOW_PRIVATE_DESTINATIONS: "true",
  OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:4318",
};
test("accepts the isolated external trace fixture", () => {
  expect(() => checkTarget(fixture)).not.toThrow();
});
test.each(Object.keys(fixture))("refuses a mismatched %s", (key) => {
  expect(() => checkTarget({ ...fixture, [key]: "unexpected" })).toThrow();
});

test("503 control has its own receipts and refuses invalid signatures and missing carriers", () => {
  const secret = "whsec_" + randomBytes(32).toString("base64");
  const accept = receiver(secret, true, true);
  const id = "msg_" + "1".repeat(24);
  const body = Buffer.from(JSON.stringify({ externalId: "evt_control503" }));
  const date = new Date();
  const headers = {
    "webhook-id": id,
    "webhook-timestamp": String(Math.floor(+date / 1000)),
    "webhook-signature": new Webhook(secret).sign(id, date, body.toString()),
    traceparent: "00-" + "a".repeat(32) + "-" + "b".repeat(16) + "-01",
  };
  expect(() => accept({ ...headers, "webhook-signature": "" }, body)).toThrow();
  expect(() => accept({ ...headers, traceparent: "" }, body)).toThrow();
  const first = accept(headers, body);
  expect(() => accept(headers, body)).toThrow();
  const second = accept(
    {
      ...headers,
      traceparent: headers.traceparent.replace("b".repeat(16), "c".repeat(16)),
    },
    body,
  );
  expect([first.status, second.status]).toEqual([503, 200]);
  expect(first.deliveryHash === second.deliveryHash).toBe(true);
  expect(first.contextHash === second.contextHash).toBe(false);
  expect(() => accept(headers, body)).toThrow();
});

test("interleaved deliveries keep their own signed response sequence", () => {
  const secret = `whsec_${randomBytes(32).toString("base64")}`;
  const accept = receiver(secret, false, false);
  function attempt(event: string, id: string) {
    const body = JSON.stringify({ externalId: event });
    const now = new Date();
    return accept(
      {
        "webhook-id": id,
        "webhook-timestamp": String(Math.floor(now.getTime() / 1000)),
        "webhook-signature": new Webhook(secret).sign(id, now, body),
      },
      Buffer.from(body),
    );
  }
  const first = `msg_${"1".repeat(24)}`;
  const second = `msg_${"2".repeat(24)}`;
  expect(attempt("evt_fixture01", second)).toMatchObject({
    status: 429,
    attempt: 1,
  });
  expect(() => attempt("evt_fixture00", second)).toThrow();
  expect(attempt("evt_fixture00", first)).toMatchObject({
    status: 200,
    attempt: 1,
    contextHash: null,
  });
  expect(attempt("evt_fixture01", second)).toMatchObject({
    status: 200,
    attempt: 2,
  });
});

import { EventEmitter } from "node:events";
import type { Server } from "node:http";
import {
  FixtureFailure,
  fixtureDiagnostic,
  listenFixture,
} from "../scripts/trace-fixture-errors.ts";
import { signedStripePair } from "./fixtures/e10-stripe.ts";

test.each(["listening", "error", "throw"])(
  "port opening handles %s without a socket",
  async (event) => {
    const mock = Object.assign(new EventEmitter(), {
      listen() {
        if (event === "throw") throw new Error("private detail");
        queueMicrotask(() => mock.emit(event, new Error("private detail")));
      },
    });
    const attempt = listenFixture(mock as unknown as Server, "127.0.0.1");
    if (event === "listening") await expect(attempt).resolves.toBeUndefined();
    else await expect(attempt).rejects.toThrow(/^Trace fixture refused: port$/);
    expect(mock.listenerCount("error") + mock.listenerCount("listening")).toBe(
      0,
    );
  },
);
test("fixed diagnostics identify the stage and hide unexpected details", () => {
  for (const stage of [
    "target",
    "DNS",
    "configuration",
    "operation",
    "database",
    "duplicate",
    "port",
  ] as const)
    expect(fixtureDiagnostic(new FixtureFailure(stage))).toBe(
      `Trace fixture refused: ${stage}`,
    );
  expect(fixtureDiagnostic(new Error("private detail"))).toBe(
    "Trace fixture startup failed",
  );
});
test("unsigned fixture configuration is refused", () => {
  expect(() => signedStripePair("")).toThrow(
    "Invalid Stripe fixture configuration",
  );
});
