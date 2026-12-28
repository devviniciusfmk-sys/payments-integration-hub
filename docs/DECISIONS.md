# Decisions

The first migration defines the original event catalog and payment states, type rank, the canonical payment index, nullable currency and omission counters. An endpoint cannot subscribe to `provider.unsupported`.

Destination secrets are stored as a versioned ciphertext envelope. The gateway signing secret stays the name of an environment variable. Key material is created locally by `npm run fixtures` and is not committed.

MongoDB is the store for the event and its later deliveries because they need one transaction. A separate queue is a later choice if the volume outgrows that.

Unknown gateway codes are stored once as `provider.unsupported` with `data` null. They are not delivered, even when a signature is valid.

The chaos profile uses a dedicated `rs0` replica set with separate data and configuration volumes on an internal network. The local developer overlay publishes no MongoDB port; the host application connects through a private Unix socket. The [startup guide](../README.md#start-locally) uses that overlay.

## Operating deliveries

Run `npm run migrate` before starting either process. The ledger now covers
0001 (collections), 0002 (circuit history), 0003 (reconciliation),
0400 (GraphQL indexes), 0500 (payments) and 0700 (event traces).
A missing entry or changed checksum blocks readiness.

Use an operator token for mutations. IDs are Relay IDs, as returned by the
GraphQL API. The [schema](../schema.graphql) lists each result union.

- `createEndpoint` and `rotateEndpointSecret` return the signing secret once.
  Store it at the receiver immediately. Reusing the key returns a receipt
  with a null secret. The optional creation description labels the receipt
  only. The previous key remains valid for the overlap, by default 24 hours.
- `pauseEndpoint` and `resumeEndpoint` switch between active and paused.
  A pause leaves delivery history intact. It cannot recall a request already
  sent. An endpoint disabled by HTTP 410 cannot be resumed here.
- `retryDelivery` returns a DEAD or CANCELLED delivery to PENDING. The attempt
  budget resets. The delivery ID, webhook ID and previous attempts survive.
  The lease counter keeps increasing to prevent duplicate attempt numbers.
- `replayEvents` creates a new delivery and webhook ID for each matching
  original at an enabled destination. It links back to the original. Use
  1–500 event IDs or an endpoint with a receivedFrom-inclusive,
  receivedTo-exclusive range of at most seven days. Preview with
  `dryRun: true`, then use a **new** key to enqueue. A preview reserves
  no jobs. A disabled endpoint is unavailable by ID and omitted from an
  event list. The transaction refuses more than 10,000 deliveries.

Creation, rotation, retry and replay scope each idempotency key to a tenant
and operation. A key can contain 16–64 letters, digits, underscores or
hyphens. During its lifetime (24 hours by default), reuse it with identical
arguments to retrieve the saved result. Changing arguments returns
`IdempotencyKeyConflict`. After expiry a request can run again.
Business errors also consume a key. Use a fresh key once the cause is fixed.
Both `npm run migrate` and `npm start` read the optional project `.env`.
An exported `IDEMPOTENCY_TTL_HOURS` takes precedence in both commands.
Migration updates the index lifetime with `collMod`. The API refuses to
start when its configured lifetime differs from the stored one. Shortening
the lifetime can expire existing receipts immediately.

## Watching deliveries

Send a subscription to `/graphql` with `Accept: text/event-stream` and the
same authorization header as a query. Both roles can subscribe.

```graphql
subscription Updates($id: ID, $reader: String) {
  deliveryUpdated(endpointId: $id, consumerId: $reader) {
    kind
    deliveryId
    endpointId
    status
    updatedAt
  }
}
```

Use a distinct `consumerId` per independent reader sharing the same
credential and endpoint filter. Omitting it selects a single default reader.
The server records the initial time before opening the stream, then saves
a token after each publication. Reconnect with the same credential, filter
and consumer ID to resume. Updates can repeat around a restart and
report the latest document state. This stream has no client acknowledgement.
Refresh the delivery query on reconnect or on a `resync` message, which
means MongoDB no longer has the requested history.

## Delivery objectives

`npm run slo:check` reads the same [metrics](../src/graphql/endpoint-health.ts)
as `endpointHealth`. Run it with the target replica set and database in the
environment. Each output row identifies a tenant and destination. Times use
the database clock. The [thresholds](../src/graphql/slo.ts) are demo goals.

| Metric | Window | Default alert |
| --- | --- | --- |
| Successful delivery lag, p95 | 1 hour | above 60,000 ms |
| Success among SUCCEEDED and DEAD | 24 hours | below 99% for enabled destinations |
| DEAD by updatedAt | 15 minutes | above zero |

The one-hour success rate is also reported. Empty samples have a null rate
or percentile. A DEAD row counts once when its transition time falls in
the half-open window. Only a retry can take it out of DEAD. Exit codes
are 0 for no threshold breach, 1 for an alert and 2 for an unavailable check.


A receiver outage can initially leave only pending retries. During that
interval no new DEAD row contributes to the alert. The local outage test
uses one attempt so the next failed request reaches DEAD immediately.
With the default retry budget the same alert can take longer.

## Local telemetry

The separate Jaeger configuration is in `docker-compose.lgtm.yml` (the existing filename is retained for compatibility). OTLP HTTP and the query interface bind only to host loopback. The chaos project keeps its internal network. This file does not connect containers on that network to Jaeger. Application integration and end-to-end measurement require separate validation. The chaos Mongo service declares one CPU, 1 GiB of memory and a limit of 256 processes. See [external verification](EXTERNAL-VERIFICATION.md).

## External worker trial

R7. We retain one operator-reported observation as an explicit exception for historical context. In the external worker and demo trial on 28 December, the operator reported 23 s for 200 deliveries to a fast endpoint behind 100,000 pending deliveries for a saturated endpoint, using an experimental slot wake-up. This observation has not been reproduced on the integrated commit. It provides neither a validated benchmark nor evidence of capacity. The [scaling evidence protocol](EXTERNAL-VERIFICATION.md#performance) still applies to all benchmark and capacity figures.

R8. A delivery completion wakes the worker so it can look for newly eligible work. Even a completion for an endpoint below its limit can trigger one extra queue claim attempt when the queue is empty. The idle polling delay still applies when there is no further completion.
