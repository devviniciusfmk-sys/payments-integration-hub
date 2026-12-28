# Scaling

| Scenario | Evidence | First bottleneck |
| --- | --- | --- |
| Baseline | [Five local bursts](evidence/README.md) with [600](../bench/results/summary-52d4a7f7175c.json#workload.concurrency) concurrent requests each. Minimum rates were [339.7911153939265](../bench/results/summary-52d4a7f7175c.json#ingress.lowestRequestsPerSecond) requests/s and [322.8703410955969](../bench/results/summary-52d4a7f7175c.json#deliveries.lowestDeliveriesPerSecond) deliveries/s. Worst request and claim latencies at the ninety-fifth percentile were [1630.5991900000001](../bench/results/summary-52d4a7f7175c.json#ingress.worstLatencyP95Ms) ms and [10.304626999999982](../bench/results/summary-52d4a7f7175c.json#deliveries.worstClaimP95Ms) ms respectively. | Throughput flattened as concurrency increased and requests queued. The limiting component was not isolated. |
| Tenfold workload | Unmeasured. | Unmeasured. |
| Hundredfold workload | Unmeasured. | Unmeasured. |

Keep the machine, exact source commit, workload and command with each original run. The [evidence protocol](EXTERNAL-VERIFICATION.md#performance) describes the required rounds and the validated summary. Link reported figures to fields in that summary. Record the ingress request rate and tail latency, successful deliveries per second, tail latency of successful queue claims, and MongoDB operation counters and CPU per phase. These separate phases describe the measured fixture. Steady-state capacity under simultaneous traffic requires its own measurement.

The local fixture uses signed requests and the real worker with a loopback receiver. The reconciliation phase loads a prepared set of synthetic payment projections and a complete gateway snapshot for one tenant and provider. It times the transaction separately and has a ten-second acceptance threshold. A run beyond that threshold still writes its evidence and exits with an error. The job holds the pair's data and differences in memory. It batches the IDs used to close discrepancies so one filter does not approach MongoDB's BSON command size limit. During the transaction it rechecks whether the set of connections changed while the gateway snapshot was being collected.

The proposed range shard key for `events` is `{tenantId, connectionId, externalId}` in ascending order. Its fields, in that order, are the unique index enforcing webhook idempotency. Tenant-scoped queries can narrow routing to matching ranges, and a query with the complete key can target a single shard. A broad tenant query may still reach multiple shards if that tenant's ranges are split. Connection and external identifiers add cardinality. The benefit depends on the actual distribution of the leading values. A large tenant or a concentrated write pattern can make some chunks hotter than others.

The proposed key for `deliveries` is `{tenantId, _id}` in ascending order. Tenant-scoped reads can narrow routing, but a global next-job claim has no tenant in its filter and would fan out. The [architecture decision](DECISIONS.md) keeps the event and delivery writes in one transaction today. Move the queue claim off MongoDB before sharding the delivery store, and preserve the durable handoff from the event transaction.

Each worker process admits up to `WORKER_CONCURRENCY` deliveries. Within that total, `WORKER_ENDPOINT_CONCURRENCY` limits each endpoint. The [configuration parser](../src/config.ts) defines the defaults and accepted ranges. Set the endpoint limit to a positive integer at most equal to the global limit. A lower endpoint limit leaves capacity for other destinations. Separate worker processes each have their own limits.

The worker checks capacity before acquiring a lease. It skips saturated endpoints when reclaiming expired leases or claiming pending work. Concurrent HTTP deliveries can finish in a different order from their queue timestamps. SIGTERM closes admission and drains previously admitted work, including a claim already submitted to MongoDB. Remaining pending work can be picked up on restart.

### Backlog at a saturated endpoint

The [external worker trial decision](DECISIONS.md#external-worker-trial) records the operator’s observation and its limits. The worker excludes saturated endpoints but still scans in due-time order. An index starting with status and endpoint would need a comparison of both expired-lease recovery and pending-job selection, including queue order and latency, before adoption.
