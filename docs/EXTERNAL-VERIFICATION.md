# External verification

Use a clean checkout of the candidate in an isolated environment. Record its full commit SHA, configuration, UTC times, command and exit status. Preserve the original evidence and record SHA-256 hashes. Use synthetic data and remove credentials and private identifiers from any material intended for sharing. Keep each commit's results separate.

## Prepare pinned images on a clean machine

The demo and chaos launchers use `--pull never`. In the candidate checkout, list the exact images used by both launchers before running them.

```bash
CHAOS_SHA="$(git rev-parse HEAD)" docker compose --env-file .env.example \
  -f docker-compose.chaos.yml --profile chaos config --images
```

For each distinct reference from the output, run `docker image pull IMAGE_REF` with the full reference, including its digest. Confirm each reference is available with `docker image inspect IMAGE_REF` on the same local Docker daemon the launchers will use. Record the full references with the evidence.

## GraphiQL and Jaeger

Use the [local start procedure](../README.md#start-locally) for GraphiQL. Capture a real browser session with a successful query and redact credentials. The query must run against the checkout being documented.

Use the [trace runbook](E10-EXTERNAL.md). The [Jaeger configuration](../docker-compose.lgtm.yml) binds OTLP HTTP and the query interface to host loopback. Keep the chaos network internal. Check the trace from ingress and persistence through delivery. Record retry and shutdown observations separately. Internal propagation needs a reviewed internal OTLP capture. Drainage needs observable in-flight work in both processes at SIGTERM. Record each check as pending when its prerequisite is absent. A screenshot is a view of one capture. Keep the sanitized evidence needed to verify each claim.

## Chaos recovery

Use the [chaos procedure](../scripts/chaos/README.md). Retain the original delivery report and independently collected fault observations, along with their checksums. Link to them after validation.

## Performance

Use five independent rounds on the same clean final commit. For each round, set `BENCH_REQUESTS=600`, `BENCH_CONCURRENCY=600` and `BENCH_ROUND` to its number from 1 to 5. Use a fresh benchmark process with the per-source quota replenished before every round. Keep the existing rate limit. Set `BENCH_OUTPUT_DIR` to an existing absolute directory outside the checkout.

Set `BENCH_MONGO_CONTAINER` to the verified disposable container and `BENCH_MONGO_URI` to the tested loopback replica-set URI. Set `round` to the next round number and run this command once for that round.

```bash
BENCH_REQUESTS=600 BENCH_CONCURRENCY=600 BENCH_ROUND="$round" \
  BENCH_OUTPUT_DIR="$BENCH_OUTPUT_DIR" BENCH_MONGO_CONTAINER="$BENCH_MONGO_CONTAINER" \
  BENCH_MONGO_URI="$BENCH_MONGO_URI" npm run bench
```

Record the environment, workload, command and exit status. Keep the phases separate when interpreting ingress and delivery results.

After all rounds, preserve the five original JSON files and their hashes. Place unmodified copies in `docs/evidence/bench/` for the evidence commit. The source SHA reported by each original stays the SHA that was measured.

The integrated benchmark tooling builds `summary-<first 12 hex digits of SHA>.json` with `node scripts/bench-summary.ts` followed by the five original paths. The summary's `rounds` manifest records each original's local filename and the SHA-256 of its bytes. Validate the summary by reopening the five files and recalculating its metrics. Round only the displayed value, keeping the source JSON unchanged. Link each measured number in [Scaling](SCALING.md) to its exact field in the summary, such as `ingress.worstLatencyP95Ms`, and link to each of the five originals in the evidence index. Report the tested workload and measured limits. Establish a bottleneck from the data before naming one.

The [load and recovery results](evidence/README.md) cover commit `52d4a7f7175c`. The [GraphiQL screenshot](images/graphiql-demo.png) and [Jaeger trace](images/jaeger-retry.png) were captured on 28 December 2026 from a clean checkout of `33c06f380cfb`. In the traced run, the receiver logged HTTP 429 for the first attempt and 200 for the second.
