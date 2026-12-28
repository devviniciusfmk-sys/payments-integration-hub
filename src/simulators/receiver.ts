import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { Webhook } from "standardwebhooks";

import { createArrivalCounter } from "./receiver-count.ts";
import { type Outcome, validateScript } from "./receiver-script.ts";

export type { Outcome } from "./receiver-script.ts";

export interface Receipt {
  id: string;
  traceId: string | null;
  receivedAt: string;
  webhookTimestamp: string;
  signatureValid: boolean;
  bodyBytes: number;
  bodySha256: string | null;
  /** Zero means the connection reset before any HTTP status was sent. */
  status: number;
}
const MAX_BODY_BYTES = 262144;

/** A synthetic destination: only hashes and transport metadata are retained. */
export function createReceiver(
  secret: string,
  outcomes: readonly Outcome[] = [{ status: 200 }],
  options: { exportReceipts?: boolean } = {},
) {
  if (!secret) throw new Error("receiver secret required");
  const script = validateScript(outcomes);
  const verifier = new Webhook(secret);
  const received: Receipt[] = [];
  let receiptOverflow = false;
  const counts = new Map<string, number>();
  const arrivals = createArrivalCounter();
  const server = createServer((request, response) => {
    if (
      options.exportReceipts &&
      request.method === "GET" &&
      request.url === "/internal/receipts" &&
      request.socket.remoteAddress === "127.0.0.1"
    ) {
      if (receiptOverflow) {
        response.writeHead(507).end();
        return;
      }
      response
        .writeHead(200, {
          "cache-control": "no-store",
          "content-type": "application/json",
        })
        .end(JSON.stringify(received));
      return;
    }
    if (
      request.method === "GET" &&
      request.url === "/internal/arrival-count" &&
      request.socket.remoteAddress === "127.0.0.1"
    ) {
      response
        .writeHead(200, {
          "cache-control": "no-store",
          "content-type": "text/plain",
        })
        .end(arrivals.snapshot());
      return;
    }
    if (request.method !== "POST" || request.url !== "/webhook") {
      response.writeHead(404).end();
      return;
    }
    arrivals.record();
    const id =
      typeof request.headers["webhook-id"] === "string"
        ? request.headers["webhook-id"]
        : "";
    const timestamp =
      typeof request.headers["webhook-timestamp"] === "string"
        ? request.headers["webhook-timestamp"]
        : "";
    const signature =
      typeof request.headers["webhook-signature"] === "string"
        ? request.headers["webhook-signature"]
        : "";
    const validId = /^msg_[0-9a-f]{24}$/.test(id);
    const traceparent = request.headers.traceparent;
    const traceId =
      typeof traceparent === "string" &&
      /^00-[a-f0-9]{32}-[a-f0-9]{16}-0[01]$/.test(traceparent)
        ? traceparent.slice(3, 35)
        : null;
    let bytes = 0;
    const chunks: Buffer[] = [];
    function record(
      status: number,
      signatureValid: boolean,
      bodySha256: string | null,
    ) {
      if (received.length < 10000)
        received.push({
          id: validId ? id : "",
          traceId,
          receivedAt: new Date().toISOString(),
          webhookTimestamp: /^\d{1,12}$/.test(timestamp) ? timestamp : "",
          signatureValid,
          bodyBytes: bytes,
          bodySha256,
          status,
        });
      else receiptOverflow = true;
    }
    request.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= MAX_BODY_BYTES) {
        chunks.push(chunk);
        return;
      }
      request.pause();
      chunks.length = 0;
      record(413, false, null);
      response
        .writeHead(413, { connection: "close" })
        .end(() => request.destroy());
    });
    request.on("end", () => {
      if (response.writableEnded) return;
      const body = Buffer.concat(chunks);
      const digest = createHash("sha256").update(body).digest("hex");
      if (!validId) {
        record(400, false, digest);
        response.writeHead(400).end();
        return;
      }
      try {
        verifier.verify(
          body,
          {
            "webhook-id": id,
            "webhook-timestamp": timestamp,
            "webhook-signature": signature,
          },
          { jsonParse: false },
        );
      } catch {
        record(401, false, digest);
        response.writeHead(401).end();
        return;
      }
      const index = counts.get(id) ?? 0;
      const outcome = script[index];
      if (!outcome) throw new Error("missing validated receiver outcome");
      counts.set(id, Math.min(index + 1, script.length - 1));
      if ("status" in outcome) {
        record(outcome.status, true, digest);
        response.writeHead(outcome.status, outcome.headers).end();
      } else if ("redirect" in outcome) {
        record(302, true, digest);
        response.writeHead(302, { location: outcome.redirect }).end();
      } else if ("reset" in outcome) {
        record(0, true, digest);
        response.destroy();
      } else {
        record(200, true, digest);
        const timer = setTimeout(
          () => response.writeHead(200).end(),
          outcome.delayMs,
        );
        response.once("close", () => clearTimeout(timer));
      }
    });
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 10000;
  return { server, received };
}
