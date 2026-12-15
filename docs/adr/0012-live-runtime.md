---
status: accepted
---

# Run claimed actions and restore provider access

[ADR 0014](0014-native-runners.md) supersedes the execution path described here.

[ADR 0013](0013-agent-execution.md) extends this decision to Chat Completions, remote workers and governed tools.

The [live journeys](../live-parity.md) replace the prototype and dual-build checks in [ADR 0004](0004-test-driven-development-and-ci.md) and [ADR 0008](0008-owner-access-and-release-checks.md). One Vite entry ships inside Hive. Browser integration exercises React against the HTTP service. Both web and Rust must independently cover at least 90% of production lines. Keep the packaging checks and verify the emitted module inventory.

## Authority and outcomes

A saved destination can be reused by several profiles. Access requires an approved key and destination revision plus a named grant or private ownership. A changed destination loses approval even if the old URL returns. Replicas use the same identity. Reporting lines grant no provider access. OpenAI-compatible profiles remain inactive.

```mermaid
flowchart LR
  A[Ready action] -->|claim and reserve together| B[SQLite intent]
  B -->|one launch| C[Claude runner]
  C -->|each outbound send| D[Check claim and current access]
  D -->|approved| E[HTTPS provider]
  C -->|scoped MCP| F[Validated ticket operation]
  F -->|commit together| G[Receipt and tool outcome]
  C -->|unknown exit| H[Owner reconciliation]
```

The process may end while the claim remains active. A model response alone has no ticket effect. The claim survives a root conversation and a reply can start another attempt. A failed attempt needs a deliberate retry. Cancellation removes authority before the stop request. Treat an admitted provider request as potentially sent. Compare the tool receipt and subsequent effects before resolving unknown work. Cost limits are SDK estimates and may overshoot.

## Key custody

The browser encrypts write-only provider values with JOSE compact JWE using RSA-OAEP-256 and A256GCM. The protected header binds company, vault, secret ID, private owner, version, operation and recovery fingerprint. The trusted runner validates the envelope before activation. Rust stores encrypted values with the company so a single online snapshot captures settings and values consistently. The private recovery key stays outside SQLite and outside the SDK process.

Generate the operator key as described in the [self-hosting guide](../self-hosting.md). Keep a protected offline copy separate from each snapshot. Rotate provider credentials through Settings and retire old versions at the provider. Keep the operator key for every retained backup that depends on it. Changing the operator key requires planned re-encryption or replacement of dependent credentials. Replacing a mount alone cannot recover them. Loss of every matching copy makes those encrypted values unusable.

Restore to a fresh installation with execution paused and fresh Hive authentication. Compare the isolated source with the snapshot cutoff. Apply later denials, check outstanding work and validate surviving envelopes locally. Confirm access before explicit resume. Unchanged eligible profiles reuse the saved key. Repeat reconciliation before switching back. Separate hosts cannot fence each other through independent SQLite files.

[Portable hosting](0015-portable-host.md) qualifies this decision for new YAML installations.
