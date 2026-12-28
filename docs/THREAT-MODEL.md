# Threat model

Protect payment facts, tenant boundaries and signing material at three
boundaries: provider to HTTP, operator to GraphQL and worker to receiver.
Use local fixtures only. **Open** means no matching test in this revision.
**Partial** describes exactly what a narrower test exercises. Controls are
requirements until supported by runtime evidence.

| Threat | Required control | Test or missing case | Status |
| --- | --- | --- | --- |
| Forged callback | Verify each provider signature before writes | [Stripe](../tests/stripe.test.ts) rejects changed bytes; [Adyen](../tests/unit/adyen.test.ts) rejects tampering and invalid batches; [PayPal](../tests/ingress/paypal.test.ts) rejects wrong signatures and headers. Zero writes requires Mongo tests. | Partial |
| Stale signed request | Check Stripe and PayPal time tolerance. Adyen event time is unsigned, so also deduplicate. | [Stripe](../tests/stripe.test.ts) and [PayPal](../tests/ingress/paypal.test.ts) test both time boundaries; [Adyen Mongo](../tests/ingress/adyen-mongo.ts) exercises replay. Mongo execution not repeated here. | Partial |
| Reserialized body | Verify Stripe against the original bytes | [stripe.test.ts](../tests/stripe.test.ts) appends a space and expects `invalid_signature`. | Partial |
| Oversized body | Enforce byte limit before parsing | [ingress/mongo.ts](../tests/ingress/mongo.ts) asserts HTTP 413 for a 16,385-byte ASCII request and later checks zero raw payloads for the preceding rejected requests. This does not prove every provider or input boundary. Mongo test not run for this documentation change. | Partial |
| Server-side request forgery | Restrict schemes, ports and resolved addresses. Allow only local PayPal fixture certificates. | [graphql-commands.test.ts](../tests/graphql-commands.test.ts) checks destination schemes, credentials, ports and loopback; [paypal.test.ts](../tests/unit/paypal.test.ts) rejects disallowed certificate URLs. [ingress/paypal.test.ts](../tests/ingress/paypal.test.ts) rejects unpinned certificate URLs. No test exercises the worker send path with private destinations disabled. | Partial |
| DNS rebinding | Validate every answer and pin the checked address on each send | Resolution changes before connect | Open |
| Redirect to internal host | Never follow a 3xx | [worker.test.ts](../tests/worker.test.ts) checks a redirect outcome without following it using a local receiver. | Partial |
| Cross-tenant read | Scope loaders, lookups, raw payloads and streams by tenant | [graphql-mongo.test.ts](../tests/graphql-mongo.test.ts) checks root IDs from other tenants return the same response as missing or invalid IDs; other query paths are not covered by that assertion. Mongo test not run here. | Partial |
| Viewer escalation | Require operator for mutations and raw bytes | [graphql-commands.test.ts](../tests/graphql-commands.test.ts) rejects six viewer mutations; [graphql-mongo.test.ts](../tests/graphql-mongo.test.ts) checks raw body access is forbidden. Mongo test not run here. | Partial |
| Forged cursor | Authenticate cursor and bind scope | [graphql-pagination.test.ts](../tests/graphql-pagination.test.ts) rejects edited cursors, a different tenant and a changed filter; [graphql-mongo.test.ts](../tests/graphql-mongo.test.ts) checks cross-tenant cursor rejection. Mongo test not run here. | Partial |
| Expensive query | Limit depth, cost, aliases and batching | [graphql-http.test.ts](../tests/graphql-http.test.ts) checks depth, cost, aliases and batching boundaries. | Partial |
| Production introspection | Disable introspection and GraphiQL | [graphql-http.test.ts](../tests/graphql-http.test.ts) checks production introspection rejection; full configuration coverage remains open. | Partial |
| Secret in logs | Redact errors, traces and responses | [config.test.ts](../tests/config.test.ts) · `encryption errors use the fixed phrases` checks config errors only | Partial |
| Swapped ciphertext | Bind AES-256-GCM to tenant, endpoint and secret ID | [crypto.test.ts](../tests/security/crypto.test.ts) checks tag size and binding to tenant, endpoint and secret ID. | Partial |
| Master key exposure | Version keys, re-encrypt and rotate affected signing secrets | [worker.mongo.ts](../tests/integration/worker.mongo.ts) runs completed master-key rotation twice; [crypto.test.ts](../tests/security/crypto.test.ts) checks zero references to the old key version. Interruption and resumption are not tested by that rotation case. Mongo test not run here. | Partial |
| Stale worker completion | Match current lease token on completion | [worker.mongo.ts](../tests/integration/worker.mongo.ts) reclaims an expired lease and asserts the stale owner cannot complete or create an attempt. Mongo test not run here. | Partial |
| Duplicate ingestion | Unique tenant, connection and event ID in one transaction | [ingress/mongo.ts](../tests/ingress/mongo.ts) sends 300 concurrent requests for 100 Stripe events and asserts 100 accepted events, 200 duplicates and 200 deliveries to two endpoints. Other providers and configurations need separate evidence. Mongo test not run here. | Partial |
| Mutation key reuse | Compare canonical request hash within tenant and operation | [graphql-operations-mongo.test.ts](../tests/graphql-operations-mongo.test.ts) checks conflicts for createEndpoint and replayEvents; rotateEndpointSecret and retryDelivery conflicts are not covered there. Mongo test not run here. | Partial |
| Unknown code dispatched | Audit only, no subscription | [gateway.test.ts](../tests/gateway.test.ts) · `an unknown gateway code is audit-only` checks classification only | Partial |
| Unintended Mongo exposure | No published MongoDB port; use a private Unix socket for the local demo | [compose-local.test.ts](../tests/compose-local.test.ts) checks local Compose configuration; live isolation remains unverified | Partial |

The tests listed here do not establish gateway interoperability or live isolation. The [recovery exercise](evidence/README.md#recovery) covers a worker interruption and a MongoDB outage with synthetic traffic.
