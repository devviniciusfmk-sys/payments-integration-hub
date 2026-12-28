import { EventEmitter } from "node:events";
import { expect, test, vi } from "vitest";
import { createReceiver } from "../src/simulators/receiver.ts";
import {
  arrivalDelta,
  createArrivalCounter,
} from "../src/simulators/receiver-count.ts";
import { prepareSourceExport } from "../src/telemetry-export.ts";

test("arrival evidence counts each POST before reading bytes, independently of traces or receipts", () => {
  const { server, received } = createReceiver(
    Buffer.alloc(32, 1).toString("base64"),
  );
  function invoke(method: string, url: string, remoteAddress = "127.0.0.1") {
    const request = Object.assign(new EventEmitter(), {
      method,
      url,
      socket: { remoteAddress },
      headers: { "user-agent": "synthetic-canary" },
    });
    const response = { writeHead: vi.fn().mockReturnThis(), end: vi.fn() };
    server.emit("request", request, response);
    return response;
  }
  const snapshot = () =>
    invoke("GET", "/internal/arrival-count").end.mock.calls[0]?.[0] as string;
  const before = snapshot();
  expect(
    invoke("GET", "/internal/arrival-count", "192.0.2.1").writeHead,
  ).toHaveBeenCalledWith(404);
  invoke("GET", "/webhook");
  expect(arrivalDelta(before, snapshot())).toBe(0);
  for (let i = 0; i < 3; i++) invoke("POST", "/webhook");
  expect(received).toHaveLength(0);
  expect(arrivalDelta(before, snapshot())).toBe(3);
  expect(snapshot()).not.toContain("synthetic-canary");
});

test("missing, restarted, decreased, malformed and oversized windows are distinct from zero", () => {
  const counter = createArrivalCounter();
  const start = counter.snapshot();
  expect(arrivalDelta(undefined, start)).toBeUndefined();
  expect(arrivalDelta(start, "")).toBeUndefined();
  expect(() =>
    arrivalDelta(start, createArrivalCounter().snapshot()),
  ).toThrow();
  counter.record();
  expect(() => arrivalDelta(counter.snapshot(), start)).toThrow();
  expect(() => arrivalDelta(start, "bad")).toThrow();
  expect(arrivalDelta(start, start.replace(/ 0$/, " 999999"))).toBe(999999);
  expect(() => arrivalDelta(start, start.replace(/ 0$/, " 1000000"))).toThrow();
});

test("SDK boundary supplies only fixed fields, counts and statuses", async () => {
  const add = vi.fn();
  const span = vi.fn();
  const source = prepareSourceExport({ add, span });
  const root = source.telemetry.start("webhook");
  root.end("ok");
  const delivery = source.telemetry.start("delivery", root.traceparent, 1);
  delivery.end("http_error");
  expect(add.mock.calls).toEqual([
    ["hub.operations", "1", 1, { "hub.stage": "ingress", "hub.result": "ok" }],
    [
      "hub.operations",
      "1",
      1,
      { "hub.stage": "delivery", "hub.result": "http_error" },
    ],
  ]);
  const item = span.mock.calls[1]?.[0];
  expect(Object.keys(item).sort()).toEqual(
    [
      "name",
      "traceId",
      "spanId",
      "parentSpanId",
      "startTimeMs",
      "endTimeMs",
      "status",
      "attributes",
    ].sort(),
  );
  expect(item).toMatchObject({
    name: "delivery",
    status: "ERROR",
    attributes: { "hub.stage": "delivery", "hub.delivery_attempt": 1 },
  });
  expect(() =>
    source.telemetry.start("webhook", undefined, undefined, Number.NaN),
  ).toThrow();
  expect(await source.sourceComplete()).toBe(true);
});

test("sync and async adapter failures invalidate evidence and preserve business completion", async () => {
  const add = vi.fn(() => {
    throw new Error("synthetic-canary");
  });
  const span = vi.fn(async () => {
    throw new Error("synthetic-canary");
  });
  const source = prepareSourceExport({ add, span });
  source.telemetry.start("webhook").end("ok");
  expect(span).toHaveBeenCalledTimes(1);
  expect(add).toHaveBeenCalledTimes(1);
  expect(await source.sourceComplete()).toBe(false);
});
