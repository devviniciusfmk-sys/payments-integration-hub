# Payments Integration Hub

Payment gateways can retry a webhook or send events out of order. A duplicate must not create a second delivery, and late events still need to converge on the same payment state. The hub verifies and normalizes Stripe, Adyen and PayPal notifications. It records an event and queues its deliveries in one MongoDB transaction.

This is a local demo with synthetic payments. My production work with PayPal, Adyen and Stripe was in Python. I used Node.js, GraphQL and MongoDB here to explore the same integration problem in a different stack.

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

## Start locally

Use a fresh checkout on Linux with Bash, Node.js 24, npm and Docker Compose backed by a local Docker socket. Keep ports 27017 and 3000 free. Install dependencies with `npm ci`. Then start MongoDB, the API and the delivery worker.

```bash
bash scripts/start-local.sh
```

Once the API reports it is ready, open GraphiQL at `http://127.0.0.1:3000/graphql`. In the Headers pane, set `Authorization` to `Bearer ` followed by the token from the file path printed at startup. Try `{ events(first: 5) { edges { node { id } } } }`. The API database starts empty.

Each launch creates new credentials outside the checkout. The launcher adds a bridge for the local MongoDB project and publishes its port on IPv4 loopback. Jaeger and the chaos exercise have separate setup.

## Run the demo

With the disposable replica set running, use a second terminal in the same checkout.

```bash
H_TEST_MONGO_URI='mongodb://127.0.0.1:27017/?replicaSet=rs0&directConnection=true' \
  npm run test:handoff:mongo
```

The demo uses a temporary database. It sends a signed synthetic Stripe event twice to its own loopback API. The first request queues an original for each of two endpoints. The duplicate adds none. The demo starts its own local HTTP receiver and runs the worker’s delivery code against it. The receiver verifies both signatures. The test checks the stored attempts and removes its temporary database.

## Stop locally

Press Ctrl+C in the launcher terminal to stop the API and worker. MongoDB stays available for the demo. When finished, run the exact `stop mongo` command printed by the launcher. It targets that launch’s Docker socket and Compose project, frees port 27017 and keeps the MongoDB data volumes. Use it after a failed launch too if the command was printed. The printed credentials directory stays on disk. Keep it private.

## Explore the hub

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
