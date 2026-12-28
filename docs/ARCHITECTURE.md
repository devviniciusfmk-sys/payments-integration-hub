# Architecture

The local hub verifies Stripe, Adyen and PayPal notifications, normalizes events and records them with delivery jobs in a MongoDB transaction. Payment projections converge when events arrive out of order. The worker claims jobs with leases, signs requests and retries delivery. GraphQL exposes tenant-scoped data and operations; reconciliation compares projections with a gateway snapshot.

Worker concurrency is limited globally and per endpoint within each process. SIGTERM stops admission and drains admitted work. See [decisions](DECISIONS.md) and [scaling](SCALING.md) for ordering, limits and evidence.

The local demo uses synthetic data and an isolated MongoDB socket. Chaos uses a separate disposable Compose project. Telemetry and Jaeger require the separate [external setup](E10-EXTERNAL.md).
