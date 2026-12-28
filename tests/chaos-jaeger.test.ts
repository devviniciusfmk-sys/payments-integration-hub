import { expect, test } from "vitest";
import { queryJaegerPair } from "../scripts/chaos/jaeger.ts";

const start = "2026-12-28T14:00:00Z";
const end = "2026-12-28T14:01:00Z";
function payload() {
  const make = (traceId: string, deliveries: number) => [
    { traceId, spanId: "1".repeat(16), name: "ingress" },
    {
      traceId,
      spanId: "2".repeat(16),
      parentSpanId: "1".repeat(16),
      name: "persist",
    },
    ...Array.from({ length: deliveries }, (_, i) => ({
      traceId,
      spanId: String(i + 3).repeat(16),
      parentSpanId: "2".repeat(16),
      name: "delivery",
      status: { code: deliveries === 2 && i === 0 ? 2 : 1 },
    })),
  ];
  return {
    result: {
      resourceSpans: [
        { scopeSpans: [{ spans: make("a".repeat(32), 1) }] },
        { scopeSpans: [{ spans: make("b".repeat(32), 2) }] },
      ],
    },
  };
}
test("queries Jaeger v3 and checks trace hierarchy across resources", async () => {
  const request: typeof fetch = async (input) => {
    const url = new URL(String(input));
    expect(url.pathname).toBe("/api/v3/traces");
    expect(url.searchParams.get("query.serviceName")).toBe("hub");
    expect(url.searchParams.get("query.startTimeMin")).toBe(start);
    expect(url.searchParams.get("query.startTimeMax")).toBe(end);
    return Response.json(payload());
  };
  await expect(queryJaegerPair(request, start, end)).resolves.toEqual({
    traces: 2,
    spans: 7,
    errors: 1,
  });
});
test("rejects HTTP errors, malformed or insufficient responses", async () => {
  for (const response of [
    new Response(null, { status: 503 }),
    Response.json({}),
    Response.json({ result: { resourceSpans: [] } }),
  ]) {
    await expect(
      queryJaegerPair(async () => response, start, end),
    ).rejects.toThrow();
  }
});
