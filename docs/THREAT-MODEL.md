# Threat model

Protect payment facts, tenant boundaries and signing material at three
boundaries: provider to HTTP, operator to GraphQL and worker to receiver.
Use local fixtures only. **Covered** means the stated control has a cited test.
**Partial** identifies the specific remaining gap. **Open** means no matching test.

| Threat | Required control | Test or missing case | Status |
| --- | --- | --- | --- |
| Forged callback | Verify each provider signature before writes | [Stripe](../tests/stripe.test.ts) rejects changed bytes; [Adyen](../tests/unit/adyen.test.ts) rejects tampering and invalid batches; [PayPal](../tests/ingress/paypal.test.ts) rejects wrong signatures and headers. [Stripe Mongo](../tests/ingress/mongo.ts), [Adyen Mongo](../tests/ingress/adyen-mongo.ts) and [PayPal Mongo](../tests/ingress/paypal-mongo.ts) check rejected requests before writes. | Covered |
| Stale signed request | Check Stripe and PayPal time tolerance. Adyen event time is unsigned, so also deduplicate. | [Stripe](../tests/stripe.test.ts) and [PayPal](../tests/ingress/paypal.test.ts) test both time boundaries; [Adyen Mongo](../tests/ingress/adyen-mongo.ts) exercises replay. | Covered |
| Reserialized body | Verify Stripe against the original bytes | [stripe.test.ts](../tests/stripe.test.ts) appends a space and expects `invalid_signature`. | Covered |
| Oversized body | Enforce byte limit before parsing | [ingress/mongo.ts](../tests/ingress/mongo.ts) asserts HTTP 413 for a 16,385-byte ASCII request and later checks zero raw payloads for the preceding rejected requests. This does not prove every provider or input boundary. | Partial |
| Server-side request forgery | Restrict schemes, ports and resolved addresses. Allow only local PayPal fixture certificates. | [graphql-commands.test.ts](../tests/graphql-commands.test.ts) checks destination schemes, credentials, ports and loopback; [paypal.test.ts](../tests/unit/paypal.test.ts) rejects disallowed certificate URLs. [ingress/paypal.test.ts](../tests/ingress/paypal.test.ts) rejects unpinned certificate URLs. No test exercises the worker send path with private destinations disabled. | Partial |
| DNS rebinding | Validate every answer and pin the checked address on each send | Resolution changes before connect | Open |
| Redirect to internal host | Never follow a 3xx | [worker.test.ts](../tests/worker.test.ts) checks a redirect outcome without following it using a local receiver. | Covered |
| Cross-tenant read | Scope loaders, lookups, raw payloads and streams by tenant | [graphql-mongo.test.ts](../tests/graphql-mongo.test.ts) checks root IDs from other tenants return the same response as missing or invalid IDs; other query paths are not covered by that assertion. | Partial |
| Viewer escalation | Require operator for mutations and raw bytes | [graphql-commands.test.ts](../tests/graphql-commands.test.ts) rejects six viewer mutations; [graphql-mongo.test.ts](../tests/graphql-mongo.test.ts) checks raw body access is forbidden. | Covered |
| Forged cursor | Authenticate cursor and bind scope | [graphql-pagination.test.ts](../tests/graphql-pagination.test.ts) rejects edited cursors, a different tenant and a changed filter; [graphql-mongo.test.ts](../tests/graphql-mongo.test.ts) checks cross-tenant cursor rejection. | Covered |
| Expensive query | Limit depth, cost, aliases and batching | [graphql-http.test.ts](../tests/graphql-http.test.ts) checks depth, cost, aliases and batching boundaries. | Covered |
| Production introspection | Disable introspection and GraphiQL | [graphql-http.test.ts](../tests/graphql-http.test.ts) checks production introspection rejection; GraphiQL environment restrictions are also checked. | Covered |
| Secret in logs | Redact errors, traces and responses | [config.test.ts](../tests/config.test.ts) · `encryption errors use the fixed phrases` checks config errors. Trace and response redaction still need equivalent assertions. | Partial |
| Swapped ciphertext | Bind AES-256-GCM to tenant, endpoint and secret ID | [crypto.test.ts](../tests/security/crypto.test.ts) checks tag size and binding to tenant, endpoint and secret ID. | Covered |
| Master key exposure | Version keys, re-encrypt and rotate affected signing secrets | [worker.mongo.ts](../tests/integration/worker.mongo.ts) runs completed master-key rotation twice; [crypto.test.ts](../tests/security/crypto.test.ts) checks zero references to the old key version. Interruption and resumption are not tested by that rotation case. | Partial |
| Stale worker completion | Match current lease token on completion | [worker.mongo.ts](../tests/integration/worker.mongo.ts) reclaims an expired lease and asserts the stale owner cannot complete or create an attempt. | Covered |
| Duplicate ingestion | Unique tenant, connection and event ID in one transaction | [ingress/mongo.ts](../tests/ingress/mongo.ts) sends 300 concurrent requests for 100 Stripe events and asserts 100 accepted events, 200 duplicates and 200 deliveries to two endpoints. [Concurrency tests](../tests/integration/payments-concurrency.test.ts) cover parallel copies and replay of mixed Adyen batches. | Covered |
| Mutation key reuse | Compare canonical request hash within tenant and operation | [graphql-operations-mongo.test.ts](../tests/graphql-operations-mongo.test.ts) checks conflicts for createEndpoint and replayEvents; rotateEndpointSecret and retryDelivery conflicts are not covered there. | Partial |
| Unknown code dispatched | Audit only, no subscription | [gateway.test.ts](../tests/gateway.test.ts) · `an unknown gateway code is audit-only` checks classification; [unsupported.test.ts](../tests/integration/unsupported.test.ts) checks storage without delivery | Covered |
| Unintended Mongo exposure | No published MongoDB port; use a private Unix socket for the local demo | [compose-local.test.ts](../tests/compose-local.test.ts) checks the socket mount and absence of a published database port. | Covered |

The tests listed here do not establish gateway interoperability or live isolation. The [recovery exercise](evidence/README.md#recovery) covers a worker interruption and a MongoDB outage with synthetic traffic.
