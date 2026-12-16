---
status: proposed
---

# Run a private Hive server and one automatically paired Claude worker

An operator who wants one worker on the same host currently has to provision a recovery key, run the relay, enroll the owner and register the worker. In the portable installation the Rust process owns provider HTTPS connections and keeps the operator's plaintext settings in a writable directory. Only the supervisor can reach the private worker socket and read its enrollment file. The worker receives a separate credential for each assignment.

```mermaid
flowchart LR
  Owner -->|SSH tunnel| Hive
  Worker -->|Private socket| Hive
  Hive -->|HTTPS| Provider
  Hive -->|Operations and grants| SQLite
  Hive -->|Settings and keys| YAML
```

This qualifies [owner access](0008-owner-access-and-release-checks.md), [runtime and recovery](0012-live-runtime.md), [provider isolation](0013-agent-execution.md) and [native workers](0014-native-runners.md) only for new installations started with `--config`. Existing installations retain their original enrollment, encrypted credentials, financial limits and relay. The database records the installation mode and rejects implicit conversion.

## First boot and release selection

A single [Compose file](../../docker-compose.yml) can travel with its data directory. The server checks the three server mounts and sets permissions before starting threads. It drops privileges, locks the company directory and publishes private settings only for an empty installation. A missing file next to existing state requires operator recovery because generating another password would change access. The runner owns the verified CLI cache and the CLI version pin.

Docker creates missing bind directories as root, so they cannot identify the operator. Compose defaults to `USER_UID=1000` and `USER_GID=1000` with explicit overrides. A server invoked without either variable keeps the original 10001 identity. Reject ownership mismatches to avoid taking over another installation. The operator can edit private files after restart or a Settings save. Mount a writable directory because an atomic rename over a single-file bind mount can fail.

The sample tracks the server `latest` and runner `latest-claude` tags. Only a verified manual stable promotion moves them. Registries update tags individually, so retain the build revision check and use matching immutable digests during recovery. Keep older deployment files in [compat](../../compat/compose.yaml) for existing companies.

## Risk

Anyone who can read the configuration can sign in and use its provider keys. Restrict permissions and back up the file separately. A stopped write can leave the database and file at different revisions. Record pending changes before renaming and block dispatch until the published revision is identified. Enabled agents can incur unbounded charges. Require explicit opt-in and configure spending limits upstream.

See the [installation and recovery guide](../self-hosting.md#private-server-and-claude-worker).
