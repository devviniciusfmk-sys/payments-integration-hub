# Chaos recovery

This exercise checks whether deliveries finish after a worker interruption and a temporary MongoDB outage. Use an isolated, disposable environment and synthetic payments. Keep the chaos network internal. The base [Compose profile](../../docker-compose.chaos.yml) publishes no ports. The [local overlay](../../docker-compose.local.yml) belongs to the separate developer demo.

## Prepare the exercise

- Use a clean checkout, Node.js 24, installed dependencies and the pinned images already present on a local Docker daemon. Load disposable settings and point `CHAOS_AUTH_TOKENS_FILE` at the private fixture file prepared for the exercise.
- Run the authorized exercise in the foreground through the lifecycle launcher. Replace `EXERCISE_COMMAND` and its arguments with the exercise program. The launcher starts the stack and supplies `CHAOS_RUN_ID`, `CHAOS_SHA`, `COMPOSE_PROJECT_NAME` and the selected local `DOCKER_HOST` to that program.

```text
bash scripts/chaos/run.sh EXERCISE_COMMAND [ARG ...]
```

- Each invocation chooses a fresh Compose project and refuses a collision. Write evidence outside the disposable stack. The launcher stops and removes its verified containers, networks and disposable MongoDB volumes after the command finishes, fails or receives INT/TERM. Docker startup settles before cleanup begins. Keep the launcher and its exercise command running until the evidence has been copied out.
- Cleanup checks the pre-start inventory, creation time and all ownership labels. Resources with incomplete proof are left in place and the command reports an error. It cannot complete after SIGKILL, a host outage or a Docker daemon that stops responding. Use the reported project and original daemon when investigating incomplete cleanup.
- Use the project's own MongoDB replica set, data and config volumes, worker, API and fake receiver. Use disposable credentials. Keep the target inventory and resource limits with the evidence.
- Before any interruption, independently verify that the targets belong to the run. The [MongoDB preflight](check-mongo.ts) checks container identity, network, mounts and volume consumers. A mismatch stops the exercise. Preserve the volume identities across recovery.
- Use synthetic event IDs `evt_<run ID>0000` through `evt_<run ID>0999` (a fixed four-digit index). Record the subscribed endpoint IDs separately. Observe the worker exit and the MongoDB outage on distinct targets. Record the actual intervals on a shared UTC clock. The report requires at least one second of MongoDB unavailability.
- The current emitter produces four distinct capture IDs for each of 250 payment IDs, each capture worth 400 USD minor units. The Stripe adapter retains each capture ID and the projector sums the four distinct captures: 1,600 per payment and 400,000 across the run. The offline test in `tests/chaos-report.test.ts` derives these amounts from the emitted bodies through the real adapter and projector. This expectation applies to this emitter, not to earlier exercise runs.

## Validate the evidence

Collect two original JSON files. The delivery report contains events, persisted deliveries and lease tokens, attempts with start and finish times, and the receiver's timestamped receipts. The observations file contains the commit, run ID, exercise bounds, effective attempt budget, and each fault target's full ID, unavailability and recovery times. Include the effective `deliveryTimeoutMs` when it differs from the verifier's default.

Compare the captured files with the [report verifier](report.ts). Pass the actual paths, commit, run ID and one argument per endpoint in the expected set.

```text
node scripts/chaos/report.ts REPORT_PATH OBSERVATIONS_PATH FULL_SHA RUN_ID ENDPOINT_ID [ENDPOINT_ID ...]
```

The verifier requires every expected event and endpoint pair to have one successful stored delivery and a matching receipt. A receiver can see a repeat in a failure window. The verifier accounts for extra receipts only when their timing and an otherwise unrecorded lease explain them. Keep the underlying captures and hash both JSON files with SHA-256. Successful validation applies to that exercise and its supplied observations.

A full recovery run for the final candidate is pending. Add links to the real report, observations and checksum manifest once the evidence is available and checked.
