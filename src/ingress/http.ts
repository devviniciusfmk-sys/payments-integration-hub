import type { FastifyInstance } from "fastify";
import type { Db } from "mongodb";
import type { Provider } from "../domain/catalog.ts";
import type { NormalizedEvent } from "../gateways/gateway.ts";
import type { PaymentProjector } from "../ingest/projection-hook.ts";
import { stripe } from "../providers/stripe/index.ts";
import { optionalSpan, type Telemetry } from "../telemetry.ts";
import { type IngressAdapter, IngressError } from "./adapter.ts";
import { normalizedEnvelope } from "./normalized-event.ts";
import { webhookRateLimit } from "./rate-limit.ts";
import { auditRaw, type Connection, persist } from "./store.ts";

export type IngressOptions = {
  db: Db;
  maxBodyBytes: number;
  telemetry?: Telemetry;
  activeHandlers?: Set<Promise<void>>;
  adapters?: IngressAdapter[];
  projector?: PaymentProjector;
  secretFor?: (connection: Connection) => string | undefined;
};
export async function webhookRoutes(
  app: FastifyInstance,
  options: IngressOptions,
) {
  const { db } = options;
  const adapters = new Map<Provider, IngressAdapter>(
    [stripe, ...(options.adapters ?? [])].map((adapter) => [
      adapter.provider,
      adapter,
    ]),
  );
  app.removeAllContentTypeParsers();
  app.addContentTypeParser(
    "application/json",
    { parseAs: "buffer" },
    (_req, body, done) => done(null, body),
  );
  app.setErrorHandler((err, req, reply) => {
    if (err instanceof IngressError) {
      if (err.status >= 500)
        req.log.error({ code: err.message }, "Webhook ingestion failed");
      return reply.code(err.status).send({ error: err.message });
    }
    const code =
      err && typeof err === "object" && "code" in err ? err.code : null;
    if (code === "FST_ERR_CTP_BODY_TOO_LARGE")
      return reply.code(413).send({ error: "payload_too_large" });
    if (code === "FST_ERR_CTP_INVALID_MEDIA_TYPE")
      return reply.code(415).send({ error: "unsupported_media_type" });
    if (
      typeof code === "string" &&
      code.startsWith("FST_ERR_") &&
      typeof err === "object" &&
      err !== null &&
      "statusCode" in err &&
      typeof err.statusCode === "number" &&
      err.statusCode >= 400 &&
      err.statusCode < 500
    )
      return reply.code(400).send({ error: "invalid_request" });
    req.log.error({ code: "ingress_unavailable" }, "Webhook ingestion failed");
    return reply.code(503).send({ error: "retry_later" });
  });
  const activeHandlers = options.activeHandlers ?? new Set<Promise<void>>();
  let closing = false;
  if (options.telemetry) {
    app.addHook("preClose", async () => {
      closing = true;
      await Promise.all(activeHandlers);
    });
  }
  const admit = webhookRateLimit();
  app.post<{ Params: { connectionId: string }; Body: Buffer }>(
    "/webhooks/:connectionId",
    {
      bodyLimit: Math.min(options.maxBodyBytes, 262144),
      onRequest: async (req, reply) => {
        const retryAfter = admit(req.raw.socket.remoteAddress ?? "unknown");
        if (retryAfter)
          return reply
            .code(429)
            .header("retry-after", retryAfter)
            .send({ error: "rate_limited" });
      },
    },
    async (req, reply) => {
      if (closing) throw new IngressError(503, "retry_later");
      const finished = options.telemetry
        ? Promise.withResolvers<void>()
        : undefined;
      if (finished) activeHandlers.add(finished.promise);
      try {
        const ingressStart = Date.now();
        const contentType = req.headers["content-type"] ?? "";
        if (
          !/^application\/json(?:\s*;\s*charset\s*=\s*(?:"utf-8"|utf-8))?$/i.test(
            contentType,
          )
        )
          throw new IngressError(415, "unsupported_media_type");
        const id = req.params.connectionId;
        if (!/^con_[A-Za-z0-9]{16,32}$/.test(id))
          throw new IngressError(404, "connection_not_found");
        const connection = await db
          .collection<Connection>("connections")
          .findOne(
            { _id: id, status: "active" },
            {
              projection: {
                _id: 1,
                tenantId: 1,
                provider: 1,
                status: 1,
                signing: 1,
              },
            },
          );
        if (!connection) throw new IngressError(404, "connection_not_found");
        const adapter = adapters.get(connection.provider);
        if (!adapter) throw new IngressError(503, "retry_later");
        const secret = options.secretFor
          ? options.secretFor(connection)
          : process.env[connection.signing.secretRef];
        if (!secret || Buffer.byteLength(secret) < 32)
          throw new IngressError(503, "retry_later");
        const receivedAt = new Date();
        const body = req.body ?? Buffer.alloc(0);
        const notification = {
          body,
          provider: connection.provider,
          receivedAt,
        };
        await adapter.verify({
          ...notification,
          headers: req.headers,
          secret,
          toleranceSec: connection.signing.toleranceSec,
        });
        const input = {
          connection,
          body,
          contentType,
          receivedAt,
        };
        let events: NormalizedEvent[];
        try {
          const validated = normalizedEnvelope(
            connection.provider,
            receivedAt,
          ).safeParse(adapter.normalize(notification));
          if (!validated.success)
            throw new IngressError(422, "invalid_payload");
          events = validated.data;
        } catch (err) {
          if (err instanceof IngressError && err.status === 422)
            await auditRaw(db, input, null);
          throw err;
        }
        const telemetry = options.telemetry;
        const traces = telemetry
          ? events.map(() => {
              const ingress = optionalSpan(() =>
                telemetry.start("webhook", undefined, undefined, ingressStart),
              );
              const event =
                ingress &&
                optionalSpan(() =>
                  telemetry.start("event", ingress.traceparent),
                );
              return { ingress, event };
            })
          : [];
        const receipts = await persist(
          db,
          input,
          events,
          options.projector,
          traces.map((t) => t.event?.traceparent),
        ).then(
          (rows) => {
            traces.forEach(({ ingress, event }, i) => {
              event?.end(rows[i].status === "duplicate" ? "duplicate" : "ok");
              ingress?.end("ok");
            });
            return rows;
          },
          (error) => {
            for (const { ingress, event } of traces) {
              event?.end("error");
              ingress?.end("error");
            }
            throw error;
          },
        );
        if (adapter.acknowledgment)
          return reply.type("text/plain").send(adapter.acknowledgment);
        const items = receipts.map((receipt, index) => ({
          status: receipt.status,
          eventId: receipt.eventId.toHexString(),
          ...(receipt.status === "accepted" &&
          events[index].type === "provider.unsupported"
            ? { effect: "none" }
            : {}),
        }));
        return items.length === 1 ? items[0] : { receipts: items };
      } finally {
        if (finished) {
          activeHandlers.delete(finished.promise);
          finished.resolve();
        }
      }
    },
  );
}
