# Changelog

## Unreleased

- Add the live local demo and development GraphiQL query links.
- Bound worker concurrency globally and per destination; name telemetry stages ingress, persist and delivery.

- Run the isolated chaos exercise with `npm run chaos` and export verified delivery and payment evidence.

- Document the running hub, the synthetic delivery demo and how to verify recovery.
- Reconcile payment projections against a local gateway snapshot and retain discrepancy history.
- Add an isolated benchmark runner and a source check for reported scaling figures.
- Shared payment types, gateway interface, GraphQL schema, fixtures and the `rs0` Compose contract.
- Migration 0001 stores the convergence shape, including type rank and the canonical payment index.
- Collection validators name `_id`. Raw payload bodies are capped at 256 KB by byte size.
- GraphQL money is `Long`, currency is `CurrencyCode` and timestamps are `DateTime`.
- Breaking schema changes still require manual review. The schema comparator and its tests are not included.
- Telemetry settings with an uppercase M and exactly three ASCII digits before `_TELEMETRY_ENABLED` now prevent startup, even when the current setting is present. Replace those settings with `HUB_TELEMETRY_ENABLED`. Third-party namespaces outside this pattern are unaffected.
- Application startup and migrations now require MongoDB socket URIs to specify a single socket host, a nonempty replica set and `directConnection=true`.
- The local demo connects to MongoDB through a private socket and no longer publishes port 27017. The launcher supplies `HUB_MONGO_UID`, `HUB_MONGO_GID` and `HUB_MONGO_SOCKET_DIR` and cleans up the resources it can verify belong to the run when it exits.
