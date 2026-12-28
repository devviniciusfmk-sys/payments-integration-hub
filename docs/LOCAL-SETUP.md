# Local setup details

Use Linux, Bash, Node.js 24 and Docker Compose 2.24.4 or newer with a local rootful Docker daemon, no user-namespace remapping and a non-root UID/GID. Use synthetic data. The launcher creates a private mode 0700 directory and MongoDB Unix socket; the same host user and privileged administrators can access it. MongoDB data is disposable. See [external verification](EXTERNAL-VERIFICATION.md) for isolated evidence and image preparation.

The launcher verifies ownership before cleanup. On interruption, wait for it to finish. After forced termination, daemon failure or incomplete cleanup, inspect the reported project and socket before manually changing anything.

## Prepare MongoDB

```bash
docker pull docker.io/library/mongo:8.2@sha256:e0ce8c35124d4a9f9785532d1f268f39e9728ffa1cb38f46fa482436424c4bd3
```

Set `HUB_DEMO_PORT` before starting the launcher to change the default port of 3000. Return to the [three startup commands](../README.md#start-locally).
