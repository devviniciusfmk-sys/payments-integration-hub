# Payments Integration Hub

Payment gateways can retry a webhook or send events out of order. A duplicate must not create a second delivery, and late events still need to converge on the same payment state. The hub verifies and normalizes Stripe, Adyen and PayPal notifications. It records an event and queues its deliveries in one MongoDB transaction.

![GraphiQL showing a query and the local payment data it returned](docs/images/graphiql-demo.png)

## Start locally

Use Linux, Node.js 24 and Docker Compose. [Check the prerequisites](docs/LOCAL-SETUP.md) and download the pinned MongoDB image first.

```bash
npm ci
bash scripts/start-local.sh
npm run demo  # in a second terminal, once the launcher is ready
```

## Results

| Concurrent requests | Requests/s | Request latency p95 |
| --- | ---: | ---: |
| 600 (worst result for each metric over five runs) | 340 | 1,631 ms |
| 10 (one run) | 381 | 39 ms |

In the five bursts, each batch contained 200 unique webhooks and 400 duplicates. In the separate delivery phase, the lowest rate was about 323 deliveries/s. The highest p95 for claiming a queued job was 10 ms. [See the machine, workload and raw results](docs/evidence/README.md) for `52d4a7f7175c`. All payments and receivers were synthetic.

## Run the demo

`npm run demo` checks that the hub accepts three events and returns the original event ID for a duplicate. It uses GraphQL to verify that a refund received before capture stays pending until the capture arrives. Look for these lines in the terminal:

```text
3 events accepted. The duplicate returned the original event ID.
Refund before capture: PENDING with 250 awaiting capture.
```

The local receiver initially rejects a capture with HTTP 422. The demo fixes the receiver and calls `retryDelivery` through GraphQL. Compare the `webhook-id` printed for `DEAD` and `SUCCEEDED` (HTTP 204). It stays the same across attempts.

Open the printed [GraphiQL link](http://127.0.0.1:3000/graphql) and paste the query shown below the results. Set the `Authorization` header to `Bearer` followed by a space and the token from the file named by the launcher. Run the query to compare the captured and partially refunded payments.

## Stop locally

Press Ctrl+C in the launcher terminal and wait for cleanup. See [local setup](docs/LOCAL-SETUP.md) for recovery.

## How it works

I built this hub to go deep on Node.js, GraphQL and MongoDB.

```mermaid
flowchart LR
    Gateway["Payment gateway"] --> API["Webhook API: verify and normalize"]
    API --> Mongo["MongoDB: events, payments and delivery jobs"]
    Mongo --> Worker["Worker: claim, sign and retry"]
    Worker --> Receiver["Destination"]
    Worker --> Mongo
    Mongo --> GraphQL["Tenant-scoped GraphQL"]
    Snapshot["Simulated gateway snapshot"] --> Reconcile["Reconciliation"]
    Mongo --> Reconcile
    Reconcile --> Discrepancies["Discrepancy records"]
```

## What to look at

- [Webhook idempotency](migrations/0001-collections.ts#L441). The unique event key includes the tenant and connection, so separate accounts can reuse an external ID.
- [Queue leases](src/worker/queue.ts#L35). Each claim increments a token. A worker that lost the lease cannot overwrite a newer result.
- [Per-destination limits](src/worker/main.ts#L86). The worker excludes busy endpoints before claiming more work.
- [DataLoader batching](src/graphql/read-store.ts#L130). The [N+1 regression test](tests/graphql-mongo.test.ts#L501) counts database reads for twenty event trees.
- [Resumable subscriptions](src/graphql/updates.ts). A saved checkpoint lets a GraphQL subscription over server-sent events resume [after a restart](tests/graphql-operations-mongo.test.ts#L359).
- [Signing secrets](src/worker/secrets.ts#L47). AES-256-GCM binds each encrypted secret to its tenant, endpoint and secret ID.

## Tests

```bash
npm run ci:local
```

This runs Biome, TypeScript, Vitest and the documentation and GraphQL checks. Docker Compose is required to render the local configuration. The [GitHub workflow](.github/workflows/ci.yml) also starts a disposable MongoDB replica set. It checks GraphQL operations, concurrent payments, delivery retries, reconciliation and the handoff from a signed webhook to the worker. It exercises Stripe, Adyen and PayPal with local fixtures.

## Tracing a retry

Jaeger marks the first delivery attempt as an error and shows a retry without an error. Both attempts share a trace with the incoming webhook and the database write. In this run the receiver answered HTTP 429, then 200.

![Jaeger timeline showing ingress, persistence, a failed delivery and a successful retry](docs/images/jaeger-retry.png)

See the [tracing setup](docs/E10-EXTERNAL.md) to capture a trace locally.

## Recovery

In the [recovery exercise](docs/evidence/README.md#recovery), `npm run chaos` sent 1,000 events while the worker and then MongoDB were stopped with `SIGKILL`. All 1,000 deliveries succeeded. The receiver recorded one extra receipt, so consumers still need to handle retries.

## Roadmap

- Compare the current index with an index on status and destination in large queues with an offline destination.
- Measure incoming requests and outgoing deliveries while both are running.
- Test stopping and resuming master key rotation.
- Test the integrations with real gateway sandbox accounts.

## Explore the hub

- [Architecture](docs/ARCHITECTURE.md)
- [Runbook](docs/RUNBOOK.md)
- [Threat model](docs/THREAT-MODEL.md)
- [Delivery operations, retries and subscriptions](docs/DECISIONS.md)
- [PayPal fixture setup](docs/PAYPAL-LOCAL.md)
- [Chaos recovery and report validation](scripts/chaos/README.md)
- [External evidence protocol](docs/EXTERNAL-VERIFICATION.md)
- [Benchmark scope and scaling notes](docs/SCALING.md)

Reconciliation compares a complete local gateway snapshot with the stored payments for one tenant and provider. It records differences and closes resolved ones on a complete run. See the [reconciliation command](scripts/reconcile.ts) for the snapshot input.

## How I built it

Built with an AI agent workflow I designed and supervised. I set the requirements and made the architecture decisions. Independent reviews and reproducible tests check the contracts and behavior.

## Contact

vinicius@ambern.dev
