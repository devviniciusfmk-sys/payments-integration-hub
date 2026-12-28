# Chaos recovery

This exercise checks whether deliveries finish after a worker interruption and a temporary MongoDB outage. Use an isolated, disposable environment and synthetic payments. Keep the chaos network internal. The base [Compose profile](../../docker-compose.chaos.yml) publishes no ports. The [local overlay](../../docker-compose.local.yml) belongs to the separate developer demo.

## Prepare the exercise

- Use a clean checkout, Node.js 24, installed dependencies and the pinned images already present on a local Docker daemon. Run the exercise in the foreground.

```sh
npm run chaos
```

- The launcher creates a fresh Compose project and disposable credentials, then seeds a Stripe connection and one internal fake receiver. It sends 1,000 synthetic events and respects bounded `429` retries and `Retry-After`. The run verifies delivery progress, interrupts the worker with `SIGKILL`, sends events while it is down, starts the same container and waits for new deliveries. It then interrupts MongoDB, probes ingress during the outage, starts the same MongoDB container and waits for replica-set health before resuming emission.
- Leave the services under the launcher's control during the run. It checks the startup identities, labels, network, mounts and MongoDB volume consumers before fault injection and recovery. Recreating a resource changes its identity and can leave a replacement in place with incomplete cleanup.
- The launcher removes verified containers, the internal network and disposable MongoDB volumes after completion, failure, or INT, TERM or HUP. An incomplete cleanup returns an error. SIGKILL of the launcher, a host outage or an unresponsive Docker daemon can interrupt cleanup. Use the reported project and the original daemon to investigate.
- Use synthetic event IDs `evt_<run ID>0000` through `evt_<run ID>0999` (a fixed four-digit index). Record the subscribed endpoint IDs separately. Observe the worker exit and the MongoDB outage on distinct targets. Record the actual intervals on a shared UTC clock. The report requires at least one second of MongoDB unavailability.
- The current emitter produces four distinct capture IDs for each of 250 payment IDs, each capture worth 400 USD minor units. The Stripe adapter retains each capture ID and the projector sums the four distinct captures: 1,600 per payment and 400,000 across the run. The offline test in `tests/chaos-report.test.ts` derives these amounts from the emitted bodies through the real adapter and projector. This expectation applies to this emitter, not to earlier exercise runs.

## Recovery result

On commit `52d4a7f7175c`, `npm run chaos` stopped the worker and then MongoDB with `SIGKILL`. All 1,000 events reached their destination. The receiver recorded one extra receipt. The 250 projected payments matched the expected total. See the [summary](../../docs/evidence/chaos/summary.json) and [outage observations](../../docs/evidence/chaos/observations.json).

## Validate the evidence

The launcher prints the directory holding `report.json`, `observations.json`, `summary.json` and `SHA256SUMS` after it verifies the collected evidence. The report holds persisted events, deliveries, lease tokens, attempt times and receipts for signature-verified deliveries retrieved over loopback inside the fake receiver. The observations include the full checkout SHA, run ID, attempt budget and the outage and recovery times for both original targets. The summary includes counts, repeated receipts, projected payments and captured minor units. A missing receipt, failed collection, unverified recovery or wrong total returns a nonzero exit code.

Compare the captured files with the [report verifier](report.ts). Pass the actual paths, commit, run ID and one argument per endpoint in the expected set.

```text
node scripts/chaos/report.ts REPORT_PATH OBSERVATIONS_PATH FULL_SHA RUN_ID ENDPOINT_ID [ENDPOINT_ID ...]
```

The verifier requires every expected event and endpoint pair to have one successful stored delivery and a matching receipt. A receiver can see a repeat in a failure window. The verifier accounts for extra receipts only when their timing and an otherwise unrecorded lease explain them. Keep the underlying captures and hash both JSON files with SHA-256. Successful validation applies to that exercise and its supplied observations.

A run validates only the supplied observations and captured evidence. Keep its report, observations and checksum manifest together with the measured commit.
