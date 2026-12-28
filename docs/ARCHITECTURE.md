# Architecture

A payment has two histories: the gateway describes money movements, while the receiver records whether it received the notification. A failed delivery does not reverse a capture.

## Boundaries and write path

| Boundary | Contract | Code |
| --- | --- | --- |
| Provider to hub | Verify the notification and normalize it into events; unsupported codes are audit-only. | [Gateway](../src/gateways/gateway.ts), [catalog](../src/domain/catalog.ts) |
| Durable state | Store the event and raw payload, project the payment and enqueue original deliveries in a transaction. A duplicate does not create another original. | [Migrations](../migrations/0001-collections.ts), [decisions](DECISIONS.md) |
| Worker to receiver | Claim due work with a lease, sign the webhook, record attempts and retry as policy allows. | [Queue](../src/worker/queue.ts), [policy](../src/worker/policy.ts) |
| Support API | Tenant-scoped GraphQL reads and operator actions expose durable state. | [Schema](../schema.graphql), [routes](../src/graphql/routes.ts) |

| Index | Question |
| --- | --- |
| `uniq_event` | Has this tenant already received this external ID on this connection? |
| `uniq_payment` | Which payment belongs to this tenant, provider and reference? |
| `uniq_delivery` | Is an original delivery already queued for this event and endpoint? |
| `uniq_attempt` | Has this delivery attempt number already been recorded? |

Raw payload retention is separate from durable event and attempt history. See [decisions](DECISIONS.md) for retention and operational details.

## Events out of order

For each payment the projector orders facts by occurrence time, type rank, provider type, external ID and connection ID. Arrival time does not determine the outcome. A refund may arrive before its capture; duplicate events do not contribute twice. The projector bounds contributing events and records omissions and anomalies; see [payment projection](../src/domain/project.ts) and [decisions](DECISIONS.md).

## Delivery and operations

Jobs move from `PENDING` to `IN_FLIGHT`, then to `SUCCEEDED`, back to `PENDING` for retry, or to `DEAD` or `CANCELLED` according to the result. A reclaimed lease has a new token, so a stale worker cannot complete it. A request may already have reached the receiver, which must deduplicate its `webhook-id`. Each worker process limits total and per-endpoint concurrency. SIGTERM stops admission and drains admitted work.

Reconciliation compares a gateway snapshot with stored payment projections. The local demo uses synthetic data and a private MongoDB socket; chaos uses a separate disposable project. Read the [runbook](RUNBOOK.md), [threat model](THREAT-MODEL.md), [scaling notes](SCALING.md) and [external verification](EXTERNAL-VERIFICATION.md) for operational limits and evidence.
