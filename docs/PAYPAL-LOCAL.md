# PayPal demo on the webhook route

The demo uses synthetic signatures. It makes no calls to PayPal. The certificate URL identifies a local pin and is never fetched. This setup has not been tested against a PayPal account.

## Setup

A connection with provider `paypal` and status `active` must reference an environment variable named `PAYPAL_FIXTURE_*` through `signing.secretRef`. Supply its value to the API process as a JSON object with exactly these fields.

| Field | Requirement |
| --- | --- |
| `connectionId` | Exact database connection ID. |
| `tenantId` | Tenant that owns this connection. |
| `webhookId` | Unique webhook ID for signature verification. This differs from the event ID. |
| `certUrl` | Exact permitted HTTPS PayPal certificate URL, including its certificate ID. |
| `certificatePem` | One pinned RSA public key in SPKI format for the synthetic fixture or a currently valid pinned X.509 certificate with an RSA key of at least 2048 bits. Encode PEM newlines in JSON. |

Use [the fixture builder](../tests/ingress/paypal-fixture.ts) for the in-memory example. Keep the signing key in the synthetic sender only. The API never needs a private key. Rotate the public material and restart the API together. The process fails startup for an active PayPal row with absent, malformed, shared webhook ID or mismatched configuration. Disabled rows need no configuration. Newly added or changed bindings require a restart and return 404 while unavailable. Disabling a connection takes effect on the next lookup.

## Local proof

The offline suite includes [the ingress contract](../tests/ingress/paypal.test.ts). The Mongo operator can run `node tests/ingress/paypal-mongo.ts` with `INGRESS_TEST_MONGO_URI` set to a disposable loopback replica set with explicit port and replica set name. The script uses a fresh database with prefix `pp_`, leaves it in place and injects HTTP requests into Fastify without a listening socket. It checks 401 with zero write attempts, the original bytes, the accepted receipt and an unchanged snapshot on replay. A successful run prints a summary and exits with status zero.
