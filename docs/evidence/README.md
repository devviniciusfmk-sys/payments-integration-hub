# Verified results

These runs used commit `52d4a7f7175c8d3b062e077a26c29189f366c315` on 28 December 2026. The machine was a Linux x64 virtual machine with 4 logical CPUs at 2.1 GHz and 16 GB of memory, running Node.js 24.24.0 and MongoDB 8.2.12 as a single-node replica set. Payments and receivers were synthetic and local.

## Load

Five rounds sent 600 signed webhooks at once: 200 unique events and 400 duplicates. The table shows the worst round.

| Measure | Worst of five rounds |
| --- | --- |
| Requests answered | 340 per second |
| Request latency p95 | 1,631 ms |
| Successful deliveries | 323 per second |
| Queue claim p95 | 10 ms |

The burst latency is mostly waiting in line. One run at each lower concurrency shows where the API saturates:

| Concurrent requests | Requests per second | Latency p95 |
| --- | --- | --- |
| 1 | 180 | 7 ms |
| 10 | 381 | 39 ms |
| 50 | 372 | 350 ms |
| 150 | 370 | 1,520 ms |

Source files: [bench](bench/), with the five rounds hashed in the summary.

## Recovery

`npm run chaos` killed the worker and then MongoDB with `SIGKILL` while 1,000 events were being sent. All 1,000 deliveries succeeded. One receipt was repeated, which at-least-once delivery allows. The 250 payments added up to the expected total.

Source files: [chaos](chaos/).
