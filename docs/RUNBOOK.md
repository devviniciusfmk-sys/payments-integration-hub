# Runbook

Use synthetic data and follow [local setup](LOCAL-SETUP.md). Thresholds below are defaults and may be configured by environment. For a running target, `npm run slo:check` reports each tenant and destination. Exit 0 means no threshold breach, 1 an alert, and 2 an unavailable check. See [objectives and windows](DECISIONS.md#delivery-objectives).

| Alert | Action |
| --- | --- |
| Successful delivery lag p95 above 60,000 ms over one hour | Only successful deliveries contribute; a fully stopped receiver may not trigger this alert. Inspect the destination, pending jobs and retry attempts; restore the receiver and monitor the backlog. |
| Success rate below 99% over 24 hours for enabled destinations | Inspect failed attempts and destination health; correct the cause before retrying affected deliveries. |
| Any DEAD transition in 15 minutes | Inspect the error and destination; correct the cause and retry the affected delivery using authorized operations. Pending retries may precede DEAD. |
| Check unavailable (exit 2) | Check database connectivity, configuration, migrations, destination availability and access; do not treat missing data as a healthy result. |

For the disposable chaos exercise use `npm run chaos`; inspect the printed evidence path and nonzero exit status. Stop with Ctrl+C and wait for cleanup. If cleanup is incomplete, preserve and inspect the reported project on its original daemon. See [chaos details](../scripts/chaos/README.md).
