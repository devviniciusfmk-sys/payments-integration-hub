# E10 external verification

Prepare a private manifest per full checkout SHA, round and topology. Record UTC timestamps, process start times, command, exit status and hashes of sanitized artifacts. Mark every unavailable prerequisite or missing observation. This procedure has no external results yet.

## Prepare the signed pair offline

Import `signedStripePair` from [the Stripe test fixture](../tests/fixtures/e10-stripe.ts) in the private test harness. Call `signedStripePair(process.env.STRIPE_FIXTURE_SECRET, canary)` just before the round. Supply the same test-only fixture secret as the isolated API and a fresh synthetic canary. The function returns two bodies and their matching headers in memory. Keep the exact bytes and headers together. Keep signatures, keys and canaries out of logs. To check signing alone, the offline test supplies a generated key and uses in-memory requests.

## Host loopback round

1. Obtain exclusive use of a disposable host, Mongo instance and intended ports. Check ownership and bindings before starting anything. Configure Node 24, NODE_ENV=test, HOST=127.0.0.1, PORT=3000, ALLOW_PRIVATE_DESTINATIONS=true, HUB_TELEMETRY_ENABLED=true and OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318. Supply the normal config including test-only AUTH_TOKENS_FILE, ENCRYPTION_KEYS, ENCRYPTION_ACTIVE_KEY, CURSOR_HMAC_SECRET, STRIPE_FIXTURE_SECRET and FAKE_RECEIVER_SECRET privately.
2. Before the first write (including migration), explicitly export MONGODB_URI='mongodb://127.0.0.1:27017/?replicaSet=rs0&directConnection=true' and MONGODB_DB=hub_trace_ followed by 16 fresh lowercase hex digits. Call checkTarget(process.env) exported by scripts/trace-loopback.ts in the launch environment. Using read-only admin queries, require hello.setName=rs0, isWritablePrimary=true and a replica configuration with exactly one member resolving only to this host on port 27017. Require listDatabases to show the chosen database absent. Refuse ambiguity, insufficient read access or a collision. Pin the same URI, database, replica identity and exclusive reservation for the round.
3. Repeat the target and topology checks in the launch context of migration, seed, API, worker and receiver. After migration require the same database and expected migrations. Start Node with --dns-result-order=ipv4first, and check lookup('localhost',{all:true}) in each context, particularly the worker: first 127.0.0.1, all answers loopback. Stop on divergence. Start the reviewed Jaeger config (host binds 127.0.0.1 on 4318 and 16686), migrate once, then run scripts/trace-loopback.ts seed once. Start tests/fixtures/e10-receiver.ts with arguments 'loopback pair', then API and worker. All script invocations use Node 24. The seeded endpoint is localhost:8080; receipt contextHash must be null.
4. Record readiness, PID/start time and empty stage series on API /metrics and worker 127.0.0.1:9464/metrics. Require zero matching service traces in a fresh capture window. Submit two signed fictional Stripe charge.captured events to /webhooks/con_hubfixture00000001 with distinct external IDs evt_fixture00 and evt_fixture01, interleaving submission before awaiting completion. Keep API, worker and receiver running throughout. The signed outbound event selects its scenario. Verify the following by delivery, independent of arrival order.

| External event | HTTP replies in order | ingress / persist / delivery | Error spans |
| --- | --- | --- | ---: |
| evt_fixture00 | 200 | 1 / 1 / 1 | 0 |
| evt_fixture01 | 429, 200 | 1 / 1 / 2 | 1 |

5. Query Jaeger /api/v3/traces with query.serviceName=hub and query.startTimeMin and query.startTimeMax set to the round's RFC3339 timestamps. Read result.resourceSpans[].scopeSpans[].spans[] and group by traceId. Inspect each full trace privately. Match the persisted event and delivery, persisted traceparent, parent of persist (ingress) and parent of each delivery attempt (persist). Require two distinct traces, seven spans, exactly one error, successful terminal deliveries and worker attempts 1 and 2 for the second event. Cross-check actual 429 against receipt and stored attempt. Same-process deltas must be API ingress/ok=2 and persist/ok=2, worker delivery/success=2 and delivery/http_error=1. Reject process replacement or missing baselines. Use a random synthetic canary in the incoming payload/header. Check for zero occurrences in application logs, collector output, queried metrics and sanitized summary, and retain counts only.
6. Run 'loopback control503' in its own disposable round with evt_control503. Expect 503 then 200 on the same delivery. Keep its traces, counters, and receipts in its own manifest.

Before migration, run the guard in the same environment as the migration command:
```sh
node --input-type=module -e 'import {checkTarget} from "./scripts/trace-loopback.ts"; checkTarget(process.env)'
```
In each host process environment, including the worker, record the exit status of this read-only DNS check:
```sh
node --dns-result-order=ipv4first --input-type=module -e 'import {lookup} from "node:dns/promises"; import assert from "node:assert/strict"; const answers = await lookup("localhost", {all:true}); assert.equal(answers[0]?.address,"127.0.0.1"); assert(answers.every(a => a.address === "127.0.0.1" || a.address === "::1")); console.log(answers)'
```

## Internal receiver propagation round

Use a separately authorized disposable fixture on a single internal network with no published ports or egress. Never bridge it to host Jaeger. Use the guarded chaos seed and the exact endpoint http://fake-receiver:8080/webhook. Require fresh exclusive Mongo rs0, a single member belonging to the project, exact MONGODB_URI=mongodb://mongo:27017/?replicaSet=rs0 and MONGODB_DB=hub_chaos absent before migration. Recheck ownership, target and guard at each process launch. Use the original chaos-entry for application processes. The receiver process needs NODE_ENV=test, CHAOS_ENABLED=1, the matching COMPOSE_PROJECT_NAME, URI, database and fixture signing secret. Use the reviewed test-only receiver in place of the default simulator, running node tests/fixtures/e10-receiver.ts internal pair. Require its DNS name to resolve only to its own internal interface. Read each process's /metrics via its own loopback. Configure telemetry for an independently reviewed internal OTLP capture that acknowledges complete exports and stays inside this network. If it is unavailable, mark the external propagation comparison pending.

Repeat the two-event pair with unchanged process identities. For each signed arrival compare the receipt's attempt number, HTTP status and signatureValid with the stored attempt. Compute the first 12 lowercase hex digits of SHA-256 over the UTF-8 webhook ID (msg_ plus the persisted delivery ObjectId), and over the expected W3C carrier (00- plus trace ID, delivery span ID and sampled flag 01, joined with hyphens). Match both hashes to the receipt, one-to-one within the same round. Require one stable delivery hash per event, distinct carrier hashes across attempts, no collisions, exactly three receipts and no rejection messages. Keep the full identifiers, carrier and comparison inputs private. Retain only abbreviated hashes, counts and verdicts. Never use a host-loopback receipt to claim HTTP propagation. Treat unrelated controls as separate rounds.

A loopback fixture startup refusal identifies the failing stage (target, DNS, configuration, operation, database, duplicate seed or port). Record the fixed message and exit status. Check the relevant prerequisite before any new round. A worker drain acknowledgement requires successful startup, finalization and close.

## Shutdown and controls

Use a separate round for SIGTERM. Establish readiness of both processes and use externally observed test barriers to hold one admitted webhook and a previously claimed delivery in flight. Record admission/claim and both process identities before signaling. Record each first SIGTERM on a monotonic clock, release the barriers and check evidence of the admitted operations finishing. Show no newly admitted webhook and no new worker claim after stopping (include a subsequent request and queued job). Require the expected terminal state for the original operations, complete span exports, one “Telemetry drain accepted” per process, no finalization or close errors, and exit status zero for each measured within 30 seconds from its own first signal. A log line alone cannot establish completion. If overlap cannot be observed, leave drainage unproved.

In separate negative controls introduce a late span and an asynchronous exporter failure during finalization. Verify the measurement is rejected. Exercise the deadline with pending work and verify nonzero exit by the configured deadline, with signal and monotonic timing evidence. Record baseline, deltas, signal, outcomes and failures separately per round. No such runtime control has been executed as part of the offline tests.
