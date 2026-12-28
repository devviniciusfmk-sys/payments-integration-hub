import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { format } from "node:util";
import Fastify from "fastify";
import { afterEach, expect, test, vi } from "vitest";
import { registerMetrics } from "../src/metrics.ts";
import { createRuntimeTelemetry } from "../src/telemetry-runtime.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function transport(
  respond: (path: string) => Response | Promise<Response> = () =>
    Response.json({}),
) {
  const requests: Array<{ path: string; body: string }> = [];
  vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:4318/capture");
  vi.stubGlobal("fetch", async (url: URL, init: RequestInit) => {
    expect(url.origin).toBe("http://127.0.0.1:4318");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    expect(init.headers).toEqual({ "content-type": "application/json" });
    requests.push({ path: url.pathname, body: String(init.body) });
    return respond(url.pathname);
  });
  return requests;
}

test("exporter receives two correlated flows and cumulative stage/result counts 2,2,2,1", async () => {
  const logs: string[] = [];
  for (const level of ["debug", "info", "log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((...args) => {
      logs.push(format(...args));
    });
  }
  const requests = transport((path) => {
    console.info("accepted %s", path);
    return Response.json({});
  });
  const marker = "synthetic-private-value";
  vi.stubEnv("OTEL_RESOURCE_ATTRIBUTES", `url=${marker}`);
  vi.stubEnv("OTEL_SERVICE_NAME", marker);
  vi.stubEnv("OTEL_EXPORTER_OTLP_HEADERS", `private=${marker}`);
  const api = createRuntimeTelemetry(),
    worker = createRuntimeTelemetry();
  for (const retry of [false, true]) {
    const root = api.telemetry.start("webhook");
    const event = api.telemetry.start("event", root.traceparent);
    if (retry)
      worker.telemetry
        .start("delivery", event.traceparent, 1)
        .end("http_error");
    worker.telemetry
      .start("delivery", event.traceparent, retry ? 2 : 1)
      .end("success");
    event.end("ok");
    root.end("ok");
  }
  for (const runtime of [api, worker]) {
    expect(runtime.measurementValid()).toBe(false);
    expect(await runtime.finalize()).toBe(true);
    expect(runtime.measurementValid()).toBe(true);
  }
  const spans = requests
    .filter((r) => r.path === "/capture/v1/traces")
    .map((r) => {
      const [group] = JSON.parse(r.body).resourceSpans;
      expect(group.resource.attributes).toEqual([
        { key: "service.name", value: { stringValue: "hub" } },
      ]);
      const [scope] = group.scopeSpans;
      expect(scope.scope).toEqual({ name: "hub" });
      const [span] = scope.spans;
      expect(span.events).toBeUndefined();
      expect(span.links).toBeUndefined();
      expect(span.status.message).toBeUndefined();
      const labels = span.attributes.map((a: { key: string }) => a.key);
      expect(labels).toEqual(
        span.name === "delivery"
          ? ["hub.stage", "hub.delivery_attempt"]
          : ["hub.stage"],
      );
      expect(span.attributes[0].value).toEqual({ stringValue: span.name });
      return span;
    });
  expect(spans).toHaveLength(7);
  const roots = spans.filter((s) => s.name === "ingress");
  expect(new Set(roots.map((s) => s.traceId)).size).toBe(2);
  for (const [i, root] of roots.entries()) {
    const flow = spans.filter((s) => s.traceId === root.traceId);
    expect(flow).toHaveLength(i + 3);
    const event = flow.find((s) => s.name === "persist");
    expect(event.parentSpanId === root.spanId).toBe(true);
    const deliveries = flow.filter((s) => s.name === "delivery");
    expect(deliveries.every((s) => s.parentSpanId === event.spanId)).toBe(true);
    expect(deliveries.map((s) => s.attributes[1].value.intValue)).toEqual(
      i === 0 ? [1] : [1, 2],
    );
  }
  expect(requests.every((r) => r.path === "/capture/v1/traces")).toBe(true);
  const counts = [api.metricsText(), worker.metricsText()];
  expect(counts[0].trim().split("\n").sort()).toEqual([
    "# TYPE hub_operations_total counter",
    'hub_operations_total{stage="ingress",result="ok"} 2',
    'hub_operations_total{stage="persist",result="ok"} 2',
  ]);
  expect(counts[1].trim().split("\n").sort()).toEqual([
    "# TYPE hub_operations_total counter",
    'hub_operations_total{stage="delivery",result="http_error"} 1',
    'hub_operations_total{stage="delivery",result="success"} 2',
  ]);
  const occurrences = (text: string) => text.split(marker).length - 1;
  const report: string[] = [];
  function check(field: string, samples: string[], expected: number) {
    expect(samples.length, field).toBeGreaterThan(0);
    const hits = samples.reduce((sum, sample) => sum + occurrences(sample), 0);
    expect(hits, field).toBe(expected);
    report.push(`${field} samples=${samples.length} hits=${hits} PASS`);
  }

  const bodies = requests.map(({ body }) => body);
  check("bodies", bodies, 0);
  expect(logs.length).toBeGreaterThanOrEqual(requests.length);
  check("logs", logs, 0);
  check("summary", [JSON.stringify(counts)], 0);
  const dir = await mkdtemp(join(tmpdir(), "hub-o6-"));
  try {
    const files: string[] = [];
    for (const [i, body] of bodies.entries()) {
      const path = join(dir, `${i}.json`);
      await writeFile(path, body, { flag: "wx", mode: 0o600 });
      files.push(await readFile(path, "utf8"));
    }
    check("files", files, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  const traceBody = requests.find((r) => r.path.endsWith("/traces"))!.body;
  const attribute = { key: "synthetic", value: { stringValue: marker } };
  for (const field of [
    "resource",
    "scope",
    "name",
    "event",
    "link",
    "traceAttribute",
    "status",
  ]) {
    const copy = JSON.parse(traceBody);
    const [group] = copy.resourceSpans;
    const [scope] = group.scopeSpans;
    const [span] = scope.spans;
    switch (field) {
      case "resource":
        group.resource.attributes.push(attribute);
        break;
      case "scope":
        scope.scope.name = marker;
        break;
      case "name":
        span.name = marker;
        break;
      case "event":
        span.events = [{ timeUnixNano: span.startTimeUnixNano, name: marker }];
        break;
      case "link":
        span.links = [
          {
            traceId: span.traceId,
            spanId: span.spanId,
            attributes: [attribute],
          },
        ];
        break;
      case "traceAttribute":
        span.attributes.push(attribute);
        break;
      case "status":
        span.status.message = marker;
        break;
    }
    check(field, [JSON.stringify(copy)], 1);
  }
  check("localMetrics", counts, 0);
  check(
    "metricLabel",
    [counts[0].replace('result="ok"', `result="${marker}"`)],
    1,
  );
  vi.restoreAllMocks();
  console.info(report.join("\n"));
});

test("empty source exports no span or counter point", async () => {
  const requests = transport();
  const runtime = createRuntimeTelemetry();
  expect(await runtime.finalize()).toBe(true);
  expect(requests).toEqual([]);
});
test("a refused trace invalidates acceptance while its local count remains", async () => {
  transport(() => new Response(null, { status: 500 }));
  const runtime = createRuntimeTelemetry();
  runtime.telemetry.start("webhook").end("ok");
  expect(await runtime.finalize()).toBe(false);
  expect(runtime.measurementValid()).toBe(false);
  expect(runtime.metricsText()).toContain('result="ok"} 1');
});
test.each(["during", "after"])(
  "late activity %s finalization invalidates acceptance",
  async (when) => {
    const pending = Promise.withResolvers<Response>();
    transport((path) =>
      path.endsWith("/traces") ? pending.promise : Response.json({}),
    );
    const runtime = createRuntimeTelemetry();
    runtime.telemetry.start("webhook").end("ok");
    const finish = runtime.finalize();
    expect(runtime.finalize()).toBe(finish);
    pending.resolve(Response.json({}));
    if (when === "after") expect(await finish).toBe(true);
    expect(() => runtime.telemetry.start("webhook")).toThrow();
    expect(await finish).toBe(when === "after");
    expect(runtime.measurementValid()).toBe(false);
  },
);
test.each(["malformed", "partial", "network"])(
  "refuses %s acknowledgement",
  async (mode) => {
    transport(() => {
      if (mode === "network") throw new Error("synthetic");
      return mode === "partial"
        ? Response.json({ partialSuccess: { rejectedSpans: "1" } })
        : new Response("invalid");
    });
    const runtime = createRuntimeTelemetry();
    runtime.telemetry.start("webhook").end("ok");
    expect(await runtime.finalize()).toBe(false);
    expect(runtime.measurementValid()).toBe(false);
  },
);

test("trace transport stalled beyond the deadline cannot be accepted later", async () => {
  const blocked = Promise.withResolvers<Response>();
  transport((path) =>
    path.endsWith("/traces") ? blocked.promise : Response.json({}),
  );
  const runtime = createRuntimeTelemetry();
  runtime.telemetry.start("webhook").end("ok");
  expect(await runtime.finalize()).toBe(false);
  blocked.resolve(Response.json({}));
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(await runtime.finalize()).toBe(false);
  expect(runtime.measurementValid()).toBe(false);
}, 8000);

test("local scrape uses the socket peer and never contacts the exporter", async () => {
  const requests = transport();
  const app = Fastify();
  try {
    const runtime = createRuntimeTelemetry();
    registerMetrics(app, runtime.metricsText);
    const denied = await app.inject({
      method: "GET",
      url: "/metrics",
      remoteAddress: "192.0.2.1",
      headers: { "x-forwarded-for": "127.0.0.1" },
    });
    expect(denied.statusCode).toBe(404);
    const response = await app.inject({
      method: "GET",
      url: "/metrics",
      remoteAddress: "127.0.0.1",
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/plain");
    expect(response.body).toBe("# TYPE hub_operations_total counter\n");
    expect(await runtime.finalize()).toBe(true);
    expect(requests).toEqual([]);
  } finally {
    await app.close();
  }
});
