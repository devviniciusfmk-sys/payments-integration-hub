# Architecture

A payment and its webhook have separate lifecycles. The gateway reports money movements. The worker records what happened when it notified a receiver. A failed delivery does not reverse a capture.

## Boundaries and write path

| Boundary | Contract | Code |
| --- | --- | --- |
| Provider to hub | Verify the notification and normalize it into events; unsupported codes are audit-only. | [Gateway](../src/gateways/gateway.ts), [catalog](../src/domain/catalog.ts) |
| Durable state | Store the event and raw payload, project the payment and enqueue original deliveries in a transaction. A duplicate does not create another original. | [Migrations](../migrations/0001-collections.ts), [decisions](DECISIONS.md) |
| Worker to receiver | Claim due work with a lease, sign the webhook, record attempts and retry as policy allows. | [Queue](../src/worker/queue.ts), [policy](../src/worker/policy.ts) |
| Support API | Tenant-scoped GraphQL reads and operator actions expose durable state. | [Schema](../schema.graphql), [routes](../src/graphql/routes.ts) |

The [write transaction](../src/db/payments.ts) makes the queue durable before the API acknowledges the event. If the process stops after commit but before the gateway gets its response, the gateway can send the event again. The unique key identifies the original event. A worker can still pick up its pending job without a second write from the gateway.

## Indexes and access patterns

The [collection migration](../migrations/0001-collections.ts) defines the uniqueness constraints and queue indexes. A [later migration](../migrations/0500-by-payment-k.ts) adds the final tie-breaker to the payment history index.

| Index | Question |
| --- | --- |
| `uniq_event` | Has this tenant already received this external ID on this connection? |
| `uniq_payment` | Which payment belongs to this tenant, provider and reference? |
| `uniq_delivery` | Is an original delivery already queued for this event and endpoint? |
| `uniq_attempt` | Has this delivery attempt number already been recorded? |
| `by_payment_k` | Which events contribute to this payment, in deterministic order? |
| `queue_due` | Which pending job has reached its next attempt time? |
| `queue_expired` | Which abandoned lease can a worker reclaim? |

Raw payload retention is separate from durable event and attempt history. See [decisions](DECISIONS.md) for retention and operational details.

## Events out of order

For each payment the projector orders facts by occurrence time, type rank, provider type, external ID and connection ID. Arrival time does not determine the outcome. A refund may arrive before its capture; duplicate events do not contribute twice. The projector bounds contributing events and records omissions and anomalies; see [payment projection](../src/domain/project.ts) and [decisions](DECISIONS.md).

## Delivery and operations

The [delivery policy](../src/worker/policy.ts) decides the result of an attempt. The [queue](../src/worker/queue.ts) persists it. An operator can request [redelivery](../src/graphql/redelivery.ts) after fixing the destination.

| State | How a job gets here | What happens next |
| --- | --- | --- |
| `PENDING` | The transaction creates a job, a retry is scheduled or an operator retries it. | A worker claims it when due and capacity is available. |
| `IN_FLIGHT` | A worker acquires a lease. | The worker sends a signed request. An expired lease can be reclaimed with a new token. |
| `SUCCEEDED` | The receiver returns a successful response. | Automatic attempts stop. |
| `DEAD` | A permanent error or an exhausted attempt budget stops retries. | Fix the receiver and call `retryDelivery` on the existing job. |
| `CANCELLED` | HTTP 410 disables the destination and cancels outstanding work. | Check the endpoint before requesting a manual retry. Disabled destinations cannot be retried. |

A stale worker cannot commit with an old token. Its request may already have reached the receiver, so the receiver must deduplicate by `webhook-id`. Each worker process limits total and per-endpoint concurrency. SIGTERM stops admission and drains admitted work.

Reconciliation compares a gateway snapshot with stored payment projections. The local demo uses synthetic data and a private MongoDB socket; chaos uses a separate disposable project. Read the [runbook](RUNBOOK.md), [threat model](THREAT-MODEL.md), [scaling notes](SCALING.md) and [external verification](EXTERNAL-VERIFICATION.md) for operational limits and evidence.
