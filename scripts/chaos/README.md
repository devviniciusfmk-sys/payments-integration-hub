# Chaos recovery

This exercise checks whether deliveries finish after a worker interruption and a temporary MongoDB outage. Use an isolated, disposable environment and synthetic payments. Keep the chaos network internal. The base [Compose profile](../../docker-compose.chaos.yml) publishes no ports. The [local overlay](../../docker-compose.local.yml) serves the separate developer demo.

## Prepare the exercise

- Use a clean checkout and record the full commit SHA. Give the exercise a unique run ID of six to thirty-two lowercase letters or digits and a matching `hubchaos-<run ID>` project name. Supply the commit as `CHAOS_SHA`.
- Use the project's own MongoDB replica set, data and config volumes, worker, API and fake receiver. Use disposable credentials. Keep the target inventory and resource limits with the evidence.
- Before any interruption, independently verify that the targets belong to the run. The [MongoDB preflight](check-mongo.ts) checks container identity, network, mounts and volume consumers. A mismatch stops the exercise. Preserve the volume identities across recovery.
- Use synthetic event IDs `evt_chaos_<run ID>_0` through `evt_chaos_<run ID>_999`. Record the subscribed endpoint IDs separately. Observe the worker exit and the MongoDB outage on distinct targets. Record the actual intervals on a shared UTC clock. The report requires at least one second of MongoDB unavailability.

## Validate the evidence

Collect two original JSON files. The delivery report contains events, persisted deliveries and lease tokens, attempts with start and finish times, and the receiver's timestamped receipts. The observations file contains the commit, run ID, exercise bounds, effective attempt budget, and each fault target's full ID, unavailability and recovery times. Include the effective `deliveryTimeoutMs` when it differs from the verifier's default.

Compare the captured files with the [report verifier](report.ts). Pass the actual paths, commit, run ID and one argument per endpoint in the expected set.

```text
node scripts/chaos/report.ts REPORT_PATH OBSERVATIONS_PATH FULL_SHA RUN_ID ENDPOINT_ID [ENDPOINT_ID ...]
```

The verifier requires every expected event and endpoint pair to have one successful stored delivery and a matching receipt. A receiver can see a repeat in a failure window. The verifier accounts for extra receipts only when their timing and an otherwise unrecorded lease explain them. Keep the underlying captures and hash both JSON files with SHA-256. Successful validation applies to that exercise and its supplied observations.

A full recovery run for the final candidate is pending. Add links to the real report, observations and checksum manifest once the evidence is available and checked.
