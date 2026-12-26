---
status: proposed
---

# Run a private Hive server and one automatically paired Claude worker

[ADR 0020](0020-hosted-root.md) describes how the server uses a direct provider for Root chat and reviews.

[ADR 0019](0019-operator-networking.md) supersedes the listener, portal access and publication defaults below.

An operator who wants one worker on the same host currently has to provision a recovery key, run the relay, enroll the owner and register the worker. In the portable installation the Rust process owns provider connections and keeps the operator's plaintext settings in a writable directory. HTTPS is preferred; explicitly configured HTTP is allowed only for portable providers. Only the supervisor can reach the private worker socket and read its enrollment file. The worker receives a separate credential for each assignment.

```mermaid
flowchart LR
  Owner -->|SSH tunnel| Hive
  Worker -->|Private socket| Hive
  Hive -->|HTTPS or explicit HTTP| Provider
  Hive -->|Operations and grants| SQLite
  Hive -->|Settings and keys| YAML
```

This qualifies [owner access](0008-owner-access-and-release-checks.md), [runtime and recovery](0012-live-runtime.md), [provider isolation](0013-agent-execution.md) and [native workers](0014-native-runners.md) only for new installations started with `--config`. Existing installations retain their original enrollment, encrypted credentials, financial limits and relay. The database records the installation mode and rejects implicit conversion.

## First boot and release selection

A single [Compose file](../../docker-compose.yml) can travel with its data directory. The server checks the three server mounts and sets permissions before starting threads. It drops privileges, locks the company directory and publishes private settings only for an empty installation. A missing file next to existing state requires operator recovery because generating another password would change access. The runner owns the verified CLI cache and the CLI version pin.

Docker creates missing bind directories as root, so they cannot identify the operator. Compose defaults to `USER_UID=1000` and `USER_GID=1000` with explicit overrides. A server invoked without either variable keeps the original 10001 identity. Reject ownership mismatches to avoid taking over another installation. A fresh installation can include one root-supplied `config.yaml` in the dedicated `./config/` folder or a directory selected with `HIVE_CONFIG_DIR`. This lets operators prepare a password as root without a separate ownership command. Require three root-owned mounts, empty company and worker directories and one regular configuration file with a link count of one. Check all three mounts before changing permissions. Never recursively take ownership of a populated tree, which could transfer another company’s credentials. Keep one live configuration file so changes through Settings and the host editor reach the same location. The operator can edit private files after restart or a Settings save. Mount a writable directory because an atomic rename over a single-file bind mount can fail.

The sample tracks the server `latest` and runner `latest-claude` tags. Only a verified manual stable promotion moves them. Registries update tags individually, so retain the build revision check and use matching immutable digests during recovery. Keep older deployment files in [compat](../../compat/compose.yaml) for existing companies.

## In-flight provider requests

Hive records `provider.send` when it admits a portable request. This reserves a turn and identifies the exchange. It does not prove that the provider received any bytes. After resolving the destination Hive checks the live claim again before dispatch. A ticket action can commit after this final check while the HTTP client is sending the request. Cancellation can race with delivery, so operators should allow for usage on that exchange.

Committing a tool action invalidates the attempt token. Only the same admitted request can finish accounting under the original attempt while its runner, lease and provider authorization remain valid. A receipt cannot authorize a new send, retry or ticket action. Missing usage remains incomplete.

## Provider discovery and permissions

An owner can preview model discovery with the current connection form. The server performs only the protocol's listing GET. A preview does not write a provider file, catalog or permission, and cannot authorize inference. The existing saved refresh is revisioned and can change model eligibility. Both paths check current settings before and after the network request. A different URL or protocol requires a fresh key. Save remains a separate, explicit action and does not repeat discovery. A short-lived opaque preview receipt carries only the listing evidence that can apply to the same owner, draft or saved provider, destination revision and credentials. An ID-only refresh preserves existing capability reports for reference. These reports can be incomplete for custom models. As in [agent execution](0013-agent-execution.md#authorization-and-cost), the provider determines the available levels. A capability change alone leaves saved choices and automation intact. An earlier invalidation still needs an explicit save.

The owner can separately test an allowed model on a saved provider with a single fixed greeting using the current settings revision. This may incur a charge. The portal receives a result or a safe error, and the server never runs tools or starts ticket work for the test.

Only the portable provider client accepts an explicit HTTP destination. Keys, prompts and responses are readable in transit over HTTP. The portal warns before use, and the client does not follow redirects or automatically downgrade from HTTPS. This decision does not change the legacy relay's transport rules, remote enrollment or execution authorization.

## Risk

Anyone who can read the configuration can sign in and use its provider keys. Restrict permissions and back up the file separately. A stopped write can leave the database and file at different revisions. Record pending changes before renaming and block dispatch until the published revision is identified. A valid portable binding save enables scheduling by default, while **Turn off automation** still stops it. Scheduling or choosing a model does not authorize a runtime. When a separately authorized worker actually runs, upstream calls can incur unbounded charges. Configure spending limits upstream. Preserve explicit denials and review old bindings before an upgrade.

See the [installation and recovery guide](../self-hosting.md#private-server-and-claude-worker) and [portable provider troubleshooting](../self-hosting.md#test-a-portable-provider).
