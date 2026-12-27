import { Webhook } from "standardwebhooks";
import type { createTelemetry } from "./telemetry.ts";

/** Exercises only a synthetic local destination, not the application or worker. */
export async function simulateDelivery(
  eventId: string,
  deliveryId: string,
  receiverUrl: string,
  telemetry: ReturnType<typeof createTelemetry>,
  secret: string,
): Promise<number> {
  const url = new URL(receiverUrl);
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "localhost", "::1", "[::1]"].includes(url.hostname)
  )
    throw new Error("simulator receiver must be on loopback");
  if (!/^[a-f0-9]{24}$/.test(eventId)) throw new Error("invalid event id");
  if (!/^[a-f0-9]{24}$/.test(deliveryId))
    throw new Error("invalid delivery id");
  const traceId = telemetry.newTraceId();
  telemetry.record(traceId, "webhook", `evt_${eventId}`);
  telemetry.record(traceId, "event", `evt_${eventId}`);
  const id = `msg_${deliveryId}`;
  const now = new Date();
  const body = "{}";
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "webhook-id": id,
      traceparent: `00-${traceId}-0123456789abcdef-01`,
      "webhook-timestamp": String(Math.floor(now.getTime() / 1000)),
      "webhook-signature": new Webhook(secret).sign(id, now, body),
    },
    body,
    signal: AbortSignal.timeout(5000),
    redirect: "error",
  });
  telemetry.record(traceId, "delivery", `evt_${eventId}`);
  return response.status;
}
