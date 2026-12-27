import Fastify, { type FastifyInstance } from "fastify";

export function registerMetrics(app: FastifyInstance, render: () => string) {
  app.get("/metrics", (request, reply) => {
    const peer = request.raw.socket.remoteAddress;
    if (peer !== "127.0.0.1" && peer !== "::1" && peer !== "::ffff:127.0.0.1")
      return reply.code(404).send();
    return reply
      .type("text/plain; version=0.0.4; charset=utf-8")
      .send(render());
  });
}

export async function listenWorkerMetrics(render: () => string) {
  const app = Fastify({ logger: false });
  registerMetrics(app, render);
  await app.listen({ host: "127.0.0.1", port: 9464 });
  return () => app.close();
}
