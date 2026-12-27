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

Use a fresh checkout on Linux with Bash, Node.js 24, npm and Docker Compose 2.24.4 or later. Use a local Docker Unix socket and have the pinned MongoDB image available. Run with a non-root Linux UID and GID. Use rootful Docker without user-namespace remapping so the MongoDB process maps to the same host user and group. The API listens on `127.0.0.1:3000`. Install dependencies with `npm ci`, then start MongoDB, the API and the delivery worker.

```bash
bash scripts/start-local.sh
```

Once the API reports it is ready, open GraphiQL at `http://127.0.0.1:3000/graphql`. In the Headers pane, set `Authorization` to `Bearer ` followed by the token from the file path printed at startup. Try `{ events(first: 5) { edges { node { id } } } }`. The API database starts empty and lives in memory for the duration of the run.

The launcher applies the local Compose overlay only to start MongoDB. MongoDB binds TCP to the container's own loopback for its replica set. The host application reaches it through a Unix socket in a fresh, short directory under `/tmp`. Both the directory and socket require mode `0700`. Processes with the same host UID and privileged administrators can access it. Use synthetic data and a trusted local environment. Jaeger and the chaos exercise have separate setup.

## Run the demo

Keep the launcher running and copy the full `Demo command` it prints into a second terminal in the same checkout, using the same host user. The command sets `H_TEST_MONGO_SOCKET` to this run's socket and invokes `npm run test:handoff:mongo`.

The demo uses a temporary database. It sends a signed synthetic Stripe event twice to its own loopback API. The first request queues an original for each of two endpoints. The duplicate adds none. The demo starts its own local HTTP receiver and runs the worker’s delivery code against it. The receiver verifies both signatures. The test checks the stored attempts and removes its temporary database.

## Stop locally

Press Ctrl+C in the launcher terminal after the demo. The launcher stops the API and worker, then removes the containers, networks and disposable volumes it can verify belong to this run. It also removes the run's credentials and its verified private socket. Demo data disappears when MongoDB stops. Incomplete ownership checks leave those Docker resources in place and report an error with the project name. After SIGKILL, host failure or loss of the Docker daemon, inspect that project on the original daemon before any cleanup.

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
