import Fastify, { LogController } from "fastify";
import { loadConfig, readGraphqlCursorKey } from "./config.ts";
import { createMongoClient } from "./db/client.ts";
import { workerMigrationsReady } from "./db/migrate.ts";
import { createMongoPaymentProjector } from "./db/payments.ts";
import { registerGraphql } from "./graphql/routes.ts";
import { adyenIngress } from "./ingress/adyen.ts";
import { webhookRoutes } from "./ingress/http.ts";
import { loadPayPalIngress } from "./ingress/paypal.ts";
import { registerMetrics } from "./metrics.ts";
import { measurementShutdown } from "./shutdown.ts";

async function main() {
  const config = loadConfig();
  const cursorKey = readGraphqlCursorKey(process.env);
  const client = createMongoClient(config.mongodbUri);
  const shutdown = measurementShutdown(config.telemetryEnabled, () =>
    client.close(),
  );
  const activeWebhookHandlers = new Set<Promise<void>>();
  const app = Fastify({
    logger: { level: config.logLevel },
    logController: new LogController({ disableRequestLogging: true }),
  });
  let runtime:
    | Awaited<
        ReturnType<
          typeof import("./telemetry-runtime.ts").createRuntimeTelemetry
        >
      >
    | undefined;
  let listening = false;
  app.addHook("onClose", async () => {
    try {
      // Fastify may time out a preClose hook while its handlers are still running.
      await Promise.all(activeWebhookHandlers);
      if (
        runtime &&
        (!(await runtime.finalize()) || !runtime.measurementValid())
      )
        throw new Error("Telemetry measurement incomplete");
    } finally {
      await shutdown.finish();
    }
    if (runtime && listening && !process.exitCode)
      console.info("Telemetry drain accepted");
  });
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    shutdown.start(listening);
    if (listening)
      void app.close().catch(() => {
        console.error("Hub shutdown failed");
        process.exitCode = 1;
      });
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, stop);
  try {
    await client.connect();
    if (stopping) return await app.close();
    if (
      !(await workerMigrationsReady(
        client.db(config.mongodbDb),
        config.idempotencyTtlHours,
      ))
    ) {
      throw new Error("Migrations required");
    }
    if (stopping) return await app.close();
    const db = client.db(config.mongodbDb);
    const paypal = await loadPayPalIngress(db, process.env);
    if (stopping) return await app.close();
    if (config.telemetryEnabled) {
      const { createRuntimeTelemetry } = await import("./telemetry-runtime.ts");
      runtime = createRuntimeTelemetry();
      registerMetrics(app, runtime.metricsText);
    }
    await app.register(webhookRoutes, {
      db,
      telemetry: runtime?.telemetry,
      activeHandlers: activeWebhookHandlers,
      adapters: [adyenIngress, paypal.adapter],
      secretFor: paypal.secretFor,
      projector: createMongoPaymentProjector(db),
      maxBodyBytes: config.maxBodyBytes,
    });
    registerGraphql(app, db, config, cursorKey);
    if (stopping) return await app.close();
    await app.listen({ host: config.host, port: config.port });
    listening = true;
    if (stopping) return await app.close();
    process.send?.("hub-ready");
    console.log(`hub ready on port ${config.port}`);
  } catch (cause) {
    await app.close().catch(() => console.error("Hub shutdown failed"));
    throw new Error("Hub startup failed", { cause });
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Hub startup failed");
  process.exitCode = 1;
}
