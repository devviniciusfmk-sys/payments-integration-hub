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

| Local measurement | Result |
| --- | ---: |
| Lowest ingress rate across five bursts | 340 requests/s |
| Highest request latency at the 95th percentile | 1,631 ms |
| Lowest delivery rate | 323 deliveries/s |
| Recovery after worker and database interruptions | 1,000/1,000 deliveries, one repeated receipt |

[Measurements and raw data](docs/evidence/README.md) come from commit `52d4a7f7175c`. Each burst sent 600 concurrent requests, including 400 duplicates. Ingress and delivery were timed separately. All payments and receivers were synthetic.

## Run the demo

Open the GraphiQL link printed by `npm run demo` (default [localhost](http://127.0.0.1:3000/graphql)). Paste the printed query and set the Authorization header to Bearer followed by the token from the file named by the launcher. Run the query to inspect a refund that arrived before its capture.

## Stop locally

Press Ctrl+C in the launcher terminal and wait for cleanup. See [local setup](docs/LOCAL-SETUP.md) for recovery.

## How it works

I built it to go deep on Node.js, GraphQL and MongoDB.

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

## Explore the hub

Run `npm run chaos` in a disposable environment to reproduce the recovery exercise. The [recovery report](docs/evidence/chaos/summary.json) counts receipts separately from deliveries. See a [retry trace in Jaeger](docs/images/jaeger-retry.png).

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
