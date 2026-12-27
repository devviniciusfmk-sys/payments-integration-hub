import { createHash, randomBytes } from "node:crypto";
// Stage names used by the application are mapped to the evidence contract below.
// Only the generated W3C carrier crosses the database/process boundary.
export type Stage = "webhook" | "event" | "delivery";
const resultsByStage = {
  webhook: ["ok", "error"],
  event: ["ok", "duplicate", "error"],
  delivery: [
    "success",
    "http_error",
    "gone",
    "timeout",
    "network",
    "redirect",
    "lost_lease",
    "paused",
    "disabled",
    "signing_unavailable",
    "circuit_open",
    "error",
  ],
} as const satisfies Record<Stage, readonly string[]>;
export type Result = (typeof resultsByStage)[Stage][number];
export type StageSpan = { traceparent: string; end(result: Result): void };
export interface Telemetry {
  start(
    stage: "webhook",
    parent?: undefined,
    attempt?: undefined,
    startedAt?: number,
  ): StageSpan;
  start(stage: "event", parent: string): StageSpan;
  start(stage: "delivery", parent: string, attempt: number): StageSpan;
}
// Diagnostics must never turn a successful business operation into a retry.
export function optionalSpan(
  start: () => StageSpan | undefined,
): StageSpan | undefined {
  try {
    const span = start();
    if (!span || !validCarrier(span.traceparent)) return;
    return {
      traceparent: span.traceparent,
      end(result) {
        try {
          span.end(result);
        } catch {
          /* Export failure leaves a gap in evidence. */
        }
      },
    };
  } catch {
    return undefined;
  }
}
export function validCarrier(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^00-(?!0{32}-)[0-9a-f]{32}-(?!0{16}-)[0-9a-f]{16}-0[01]$/.test(value)
  );
}

const stages = {
  webhook: { name: "ingress", number: 1 },
  event: { name: "persist", number: 2 },
  delivery: { name: "delivery", number: 3 },
} as const;
export type InternalSpan = {
  name: "ingress" | "persist" | "delivery";
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  startTimeMs: number;
  endTimeMs: number;
  status: "OK" | "ERROR";
  attributes: { "hub.stage": 1 | 2 | 3; "hub.delivery_attempt"?: number };
};
type MetricPoint = {
  attributes: { "hub.stage": 1 | 2 | 3; "hub.result": Result };
  value: number;
};

// A baseline belongs to a single emitter lifetime, even if two start in the same millisecond.
type Snapshot = {
  name: string;
  unit: string;
  temporality: string;
  monotonic: boolean;
  startTimeMs: number;
  points: MetricPoint[];
};
export function traceDigest(traceId: string) {
  if (!/^[0-9a-f]{32}$/.test(traceId)) throw new Error("Invalid trace ID");
  return createHash("sha256").update(traceId).digest("hex").slice(0, 12);
}

// Full IDs are only passed to the private comparison/export sink. The source
// takes no resource metadata, request objects, headers or dynamic labels.
export function createStageSource(
  onSpan: (span: InternalSpan) => void,
  onOperation?: (attributes: MetricPoint["attributes"]) => void,
) {
  const points = new Map<string, MetricPoint>();
  const startTimeMs = Date.now();
  const telemetry: Telemetry = {
    start(
      stage: Stage,
      parent?: string,
      attempt?: number,
      startedAt: number = Date.now(),
    ) {
      if (
        typeof stage !== "string" ||
        !Object.hasOwn(stages, stage) ||
        !Number.isSafeInteger(startedAt) ||
        startedAt < 0 ||
        (stage === "webhook" ? parent !== undefined : !validCarrier(parent)) ||
        (stage === "delivery"
          ? !Number.isSafeInteger(attempt) || (attempt ?? 0) < 1
          : attempt !== undefined)
      )
        throw new Error("Invalid stage context");
      const { number, name } = stages[stage];
      const allowedResults: readonly Result[] = resultsByStage[stage];
      const traceId = parent?.slice(3, 35) ?? randomBytes(16).toString("hex");
      const spanId = randomBytes(8).toString("hex");
      let ended = false;
      return {
        traceparent: `00-${traceId}-${spanId}-01`,
        end(result: Result) {
          if (ended) return;
          if (!allowedResults.includes(result))
            throw new Error("Invalid stage result");
          ended = true;
          const endTimeMs = Date.now();
          if (!Number.isSafeInteger(endTimeMs) || endTimeMs < startedAt)
            throw new Error("Invalid stage interval");
          const key = `${number}/${result}`;
          const point = points.get(key) ?? {
            attributes: { "hub.stage": number, "hub.result": result },
            value: 0,
          };
          point.value++;
          points.set(key, point);
          try {
            onOperation?.({ ...point.attributes });
          } catch {
            // Telemetry callbacks must not suppress the corresponding span.
          }
          onSpan({
            name,
            traceId,
            spanId,
            ...(parent ? { parentSpanId: parent.slice(36, 52) } : {}),
            startTimeMs: startedAt,
            endTimeMs,
            status:
              result === "ok" || result === "success" || result === "duplicate"
                ? "OK"
                : "ERROR",
            attributes: {
              "hub.stage": number,
              ...(attempt === undefined
                ? {}
                : { "hub.delivery_attempt": attempt }),
            },
          });
        },
      };
    },
  };
  const snapshots = new WeakSet<Snapshot>();
  function metrics(): Snapshot {
    const snapshot = {
      name: "hub.operations",
      unit: "1",
      temporality: "cumulative",
      monotonic: true,
      startTimeMs,
      points: Array.from(points.values(), (p) => ({
        attributes: { ...p.attributes },
        value: p.value,
      })),
    };
    snapshots.add(snapshot);
    return snapshot;
  }
  function delta(before: Snapshot, after: Snapshot) {
    if (!snapshots.has(before) || !snapshots.has(after))
      throw new Error("Emitter changed");
    const key = (p: MetricPoint) =>
      `${p.attributes["hub.stage"]}/${p.attributes["hub.result"]}`;
    const counts = new Map(after.points.map((p) => [key(p), p.value]));
    for (const p of before.points) {
      const change = (counts.get(key(p)) ?? 0) - p.value;
      if (change < 0) throw new Error("Counter decreased");
      counts.set(key(p), change);
    }
    return Object.fromEntries(counts);
  }
  return { telemetry, metrics, delta };
}
