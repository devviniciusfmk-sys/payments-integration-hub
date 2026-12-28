import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";

const [entry, step, runId] = process.argv.slice(2);
const sim = process.env.SIM_STATE;
const read = (file) => JSON.parse(readFileSync(join(sim, file), "utf8"));
const settings = read("settings.json");
const events = read("chaos-db.json");
const containers = read("state.json").container;
const state = (service) =>
  containers.find(
    (item) => item.Name === `/${process.env.COMPOSE_PROJECT_NAME}-${service}-1`,
  ).State;
const endpointId = "end_hubfixture00000001";
const tenantId = "demo-tenant";
const databaseId = (index) => (index + 1).toString(16).padStart(24, "0");
const now = () => new Date().toISOString();
const save = () =>
  writeFileSync(join(sim, "chaos-db.json"), JSON.stringify(events));

function deliver() {
  if (!state("worker").Running || !state("mongo").Running) return;
  for (const event of events) event.deliveredAt ??= now();
  save();
}

const objectId = (id) => ({ toHexString: () => id });

function matches(field, selector) {
  if (selector?.$in) {
    return selector.$in.some((value) =>
      field?.toHexString
        ? value?.toHexString() === field.toHexString()
        : value === field,
    );
  }
  if (selector?.$regex) return new RegExp(selector.$regex).test(field);
  return selector === field;
}

function database() {
  deliver();
  const received = events.filter((event) => event.deliveredAt);
  const amount = new Map();
  for (const event of events) {
    amount.set(
      event.paymentRef,
      (amount.get(event.paymentRef) ?? 0) + event.amount,
    );
  }
  const collections = {
    events: events.map((event) => ({
      _id: objectId(event.id),
      tenantId,
      provider: "stripe",
      externalId: event.externalId,
    })),
    deliveries: received.map((event) => ({
      _id: objectId(event.id),
      tenantId,
      endpointId,
      eventId: objectId(event.id),
      status: "SUCCEEDED",
      leaseToken: 1,
    })),
    delivery_attempts: received.map((event) => ({
      tenantId,
      deliveryId: objectId(event.id),
      attemptNo: 1,
      outcome: "success",
      startedAt: new Date(event.deliveredAt),
      finishedAt: new Date(event.deliveredAt),
    })),
    payments: [...amount].map(([paymentRef, capturedMinor], index) => ({
      provider: "stripe",
      tenantId,
      paymentRef,
      currency: "USD",
      capturedMinor: settings.wrong_total && index === 0 ? 1 : capturedMinor,
    })),
  };
  return {
    databaseName: "hub_chaos",
    collection(name) {
      const select = (filter) => {
        if (settings.collection_fail && step === "verify")
          throw new Error("simulated collection failure");
        return collections[name].filter((row) =>
          Object.entries(filter).every(([key, value]) =>
            matches(row[key], value),
          ),
        );
      };
      return {
        find(filter) {
          const rows = select(filter);
          return {
            sort() {
              return this;
            },
            limit(count) {
              return { toArray: async () => rows.slice(0, count) };
            },
          };
        },
        countDocuments: async (filter) => select(filter).length,
      };
    },
  };
}

globalThis.chaosSimMongo = () => ({
  connect: async () => {
    assert(state("mongo").Running);
  },
  close: async () => {},
  db: () => database(),
});

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "../../src/db/client.ts") {
      return {
        url: "data:text/javascript,export const createMongoClient = globalThis.chaosSimMongo;",
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

let limited = false;
globalThis.fetch = async (url, request) => {
  if (url === "http://127.0.0.1:8080/internal/receipts") {
    if (settings.receipt_overflow) return new Response(null, { status: 507 });
    const received = events.filter((event) => event.deliveredAt);
    if (settings.missing_receipt) received.pop();
    return Response.json(
      received.map((event) => ({
        id: `msg_${event.id}`,
        receivedAt: event.deliveredAt,
        signatureValid: true,
        status: 200,
      })),
    );
  }
  assert.equal(url, "http://api:3000/webhooks/con_hubfixture00000001");
  assert.equal(request.method, "POST");
  const body = JSON.parse(request.body);
  assert.match(request.headers["stripe-signature"], /^t=\d+,v1=[a-f0-9]{64}$/);
  const index = Number(body.id.slice(-4));
  assert.equal(body.id, `evt_${runId}${String(index).padStart(4, "0")}`);
  if (step === "probe") {
    assert(!state("mongo").Running);
    return new Response(null, { status: 503 });
  }
  assert(state("mongo").Running);
  if (index >= 100 && index < 200) assert(!state("worker").Running);
  if (settings.retry_429 && index === 0 && !limited) {
    limited = true;
    appendFileSync(join(sim, "calls.jsonl"), '["retry-429","0"]\n');
    return new Response(null, { status: 429, headers: { "Retry-After": "0" } });
  }
  assert(!events.some((event) => event.externalId === body.id));
  events.push({
    id: databaseId(index),
    externalId: body.id,
    paymentRef: body.data.object.payment_intent,
    amount: body.data.object.amount_captured,
  });
  return new Response(null, { status: 202 });
};

const module = new URL(`../../${entry}`, import.meta.url);
process.argv.splice(1, 2, module.pathname);
await import(module);
if (step === "emit" && !process.exitCode) {
  deliver();
  save();
}
