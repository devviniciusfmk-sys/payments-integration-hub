import {
  type HrTime,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
} from "@opentelemetry/api";
import { JsonTraceSerializer } from "@opentelemetry/otlp-transformer";
import { resourceFromAttributes } from "@opentelemetry/resources";
import type { ReadableSpan } from "@opentelemetry/sdk-trace";
import type { InternalSpan } from "./telemetry.ts";
import { prepareSourceExport } from "./telemetry-export.ts";

const timeoutMs = 5000;
const resource = resourceFromAttributes({ "service.name": "hub" });
function hr(ms: number): HrTime {
  return [Math.floor(ms / 1000), (ms % 1000) * 1_000_000];
}

// Construct the export record from the stage contract, never from the
// ambient request, SDK resource detection, environment labels or baggage.
function exportSpan(span: InternalSpan): ReadableSpan {
  const context = {
    traceId: span.traceId,
    spanId: span.spanId,
    traceFlags: TraceFlags.SAMPLED,
  };
  return {
    name: span.name,
    kind: SpanKind.INTERNAL,
    spanContext: () => context,
    ...(span.parentSpanId
      ? { parentSpanContext: { ...context, spanId: span.parentSpanId } }
      : {}),
    startTime: hr(span.startTimeMs),
    endTime: hr(span.endTimeMs),
    duration: hr(span.endTimeMs - span.startTimeMs),
    ended: true,
    attributes: span.attributes,
    status: {
      code: span.status === "OK" ? SpanStatusCode.OK : SpanStatusCode.ERROR,
    },
    resource,
    instrumentationScope: { name: "hub" },
    events: [],
    links: [],
    droppedAttributesCount: 0,
    droppedEventsCount: 0,
    droppedLinksCount: 0,
  };
}

export function createRuntimeTelemetry() {
  const endpoint = new URL(
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT ?? "http://127.0.0.1:4318",
  );
  if (
    !["http:", "https:"].includes(endpoint.protocol) ||
    endpoint.search ||
    endpoint.hash ||
    endpoint.username ||
    endpoint.password
  )
    throw new Error("Invalid telemetry endpoint");
  if (!endpoint.pathname.endsWith("/")) endpoint.pathname += "/";
  const abort = new AbortController();
  const send = async (body: Uint8Array | undefined) => {
    if (!body) throw new Error("Telemetry serialization failed");
    const response = await fetch(new URL("v1/traces", endpoint), {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: Buffer.from(body),
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(timeoutMs)]),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw new Error("Telemetry export failed");
    }
    // The SDK's standard response handler only logs partial success. A
    // measurement requires an affirmative, complete OTLP acknowledgement.
    const ack = await response.json();
    if (
      !ack ||
      typeof ack !== "object" ||
      Array.isArray(ack) ||
      Object.keys(ack).some((key) => key !== "partialSuccess")
    )
      throw new Error("Invalid telemetry acknowledgement");
    if ("partialSuccess" in ack) {
      const partial = ack.partialSuccess;
      const count = "rejectedSpans";
      if (
        !partial ||
        typeof partial !== "object" ||
        Array.isArray(partial) ||
        Object.keys(partial).some(
          (key) => key !== count && key !== "errorMessage",
        ) ||
        ![undefined, 0, "0"].includes(partial[count]) ||
        ![undefined, ""].includes(partial.errorMessage)
      )
        throw new Error("Incomplete telemetry export");
    }
  };
  const source = prepareSourceExport({
    span: (value) =>
      send(JsonTraceSerializer.serializeRequest([exportSpan(value)])),
  });
  let accepted = false;
  let result: Promise<boolean> | undefined;
  async function finish() {
    const deadline = performance.now() + timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<false>((resolve) => {
      timer = setTimeout(() => {
        abort.abort();
        resolve(false);
      }, timeoutMs);
    });
    try {
      const ok = await Promise.race([
        source.sourceComplete(timeoutMs),
        expired,
      ]);
      accepted =
        ok && performance.now() < deadline && source.measurementValid();
    } catch {
      accepted = false;
    } finally {
      clearTimeout(timer);
    }
    return accepted;
  }
  return {
    telemetry: source.telemetry,
    metricsText() {
      const lines = ["# TYPE hub_operations_total counter"];
      for (const { attributes, value } of source.metrics().points) {
        lines.push(
          `hub_operations_total{stage="${attributes["hub.stage"]}",result="${attributes["hub.result"]}"} ${value}`,
        );
      }
      return lines.join("\n") + "\n";
    },
    finalize: () => (result ??= finish()),
    measurementValid: () => accepted && source.measurementValid(),
  };
}
