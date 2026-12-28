import { randomBytes } from "node:crypto";

export type Stage = "webhook" | "event" | "delivery";
export type TraceRecord = { traceId: string; stage: Stage; eventId: string };

/** Minimal in-memory telemetry for the local simulator. No payloads or headers. */
export function createTelemetry() {
  const records: TraceRecord[] = [];
  const counts: Record<Stage, number> = { webhook: 0, event: 0, delivery: 0 };
  return {
    newTraceId: () => randomBytes(16).toString("hex"),
    record(traceId: string, stage: Stage, eventId: string): void {
      if (
        !/^[a-f0-9]{32}$/.test(traceId) ||
        !/^evt_[A-Za-z0-9_-]{1,128}$/.test(eventId)
      ) {
        throw new Error("invalid telemetry identifier");
      }
      records.push({ traceId, stage, eventId });
      counts[stage]++;
    },
    snapshot: () => ({
      records: records.map((record) => ({ ...record })),
      counts: { ...counts },
    }),
  };
}
