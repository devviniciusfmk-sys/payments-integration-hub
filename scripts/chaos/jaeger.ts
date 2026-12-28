import { z } from "zod";

const span = z.object({
  traceId: z.string().regex(/^[a-f0-9]{32}$/),
  spanId: z.string().regex(/^[a-f0-9]{16}$/),
  parentSpanId: z
    .string()
    .regex(/^[a-f0-9]{16}$/)
    .optional(),
  name: z.string(),
  status: z.object({ code: z.number().int() }).optional(),
});
const responseSchema = z.object({
  result: z.object({
    resourceSpans: z.array(
      z.object({
        scopeSpans: z.array(z.object({ spans: z.array(span) })),
      }),
    ),
  }),
});

export async function queryJaegerPair(
  request: typeof fetch,
  start: string,
  end: string,
) {
  const from = Date.parse(start);
  const to = Date.parse(end);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to)
    throw new Error("invalid trace window");
  const url = new URL("http://127.0.0.1:16686/api/v3/traces");
  url.searchParams.set("query.serviceName", "hub");
  url.searchParams.set("query.startTimeMin", start);
  url.searchParams.set("query.startTimeMax", end);
  const response = await request(url, {
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error("Jaeger query failed");
  const data = responseSchema.parse(await response.json());
  const spans = data.result.resourceSpans.flatMap((resource) =>
    resource.scopeSpans.flatMap((scope) => scope.spans),
  );
  const traces = new Map<string, typeof spans>();
  for (const item of spans) {
    const group = traces.get(item.traceId) ?? [];
    group.push(item);
    traces.set(item.traceId, group);
  }
  if (
    spans.length !== 7 ||
    traces.size !== 2 ||
    spans.filter((item) => item.status?.code === 2).length !== 1
  )
    throw new Error("insufficient trace evidence");
  const deliveryCounts: number[] = [];
  for (const group of traces.values()) {
    const ingress = group.filter((item) => item.name === "ingress");
    const persist = group.filter((item) => item.name === "persist");
    const delivery = group.filter((item) => item.name === "delivery");
    if (
      ingress.length !== 1 ||
      persist.length !== 1 ||
      group.length !== 2 + delivery.length ||
      persist[0].parentSpanId !== ingress[0].spanId ||
      delivery.some((item) => item.parentSpanId !== persist[0].spanId) ||
      new Set(group.map((item) => item.spanId)).size !== group.length
    )
      throw new Error("invalid trace hierarchy");
    deliveryCounts.push(delivery.length);
  }
  if (deliveryCounts.sort().join(",") !== "1,2")
    throw new Error("invalid delivery trace count");
  return { traces: traces.size, spans: spans.length, errors: 1 };
}
