# Configure a company through owner MCP

Personal Codex needs to set up a company and diagnose failed runs without a browser session. The portal and MCP share Hive’s domain operations. This extends [the registry and environments decision](0018-mcp-and-agent-environments.md) and [portable providers](0015-portable-host.md).

## Authority

An existing owner bearer credential or personal Codex grant automatically gains setup authority. A named agent or a managed attempt receives none of these tools. Only managed attempts can actually search and invoke external tools. The original credential ID or verified OAuth grant travels with each new request. A long discovery rechecks that proof, recovery state and revision between pages and before publishing results.

Only a human portal session can enter or rotate secrets, create login credentials, register a worker or replace its key. This retires the former MCP mint operation. Existing credentials remain valid. An owner client can revoke access and assign existing environment secrets by ID. Treat control of a script and its secret bindings as access to the delivered values. An installer or script can send them elsewhere.

## Provider handoff

```mermaid
sequenceDiagram
    actor Human
    participant Portal
    participant Hive
    participant Codex
    participant Provider
    Human->>Portal: Approve URL, protocol, header and key
    Portal->>Hive: Seal a ten-minute share
    Codex->>Hive: Discover from share ID
    Hive->>Provider: GET model catalog
    Hive-->>Codex: IDs and short-lived preview receipt
    Codex->>Hive: Save selected models and operation ID
    Hive->>Hive: Reserve share, publish file, settle receipt
    Hive-->>Codex: Durable provider ID and revision
```

The portal can complete the same handoff using the reference. Both paths recheck the original session or credential after discovery and before publication. A share is a separate encrypted record. It cannot be selected as a worker secret. Only the sealed destination, including its path prefix, can receive the key. A successful catalog GET establishes reachability. It makes no claim about model execution. Preview results expire after three minutes. A saved provider uses the existing protected server file. Consumption and cancellation of a reserved share follow the same file proof as the provider write.

## Risk and recovery

- An old owner client may be more powerful than its operator expects. Review personal grants and bearer credentials before upgrading. Revoke unused connections.
- A dropped response after publication could lead to duplicate setup. Schema 15 records canonical intent and the provider ID. Portal approvals retain an owner-scoped operation ID after the encrypted one-time share is gone, so replay cannot mint another share. Replay a committed operation before consulting expiring references. A file matching neither the old nor proposed state stops settlement.
- A late refresh could restore a withdrawn tool. Start the refresh with a stale catalog and a new generation. Both interfaces record an upstream failure as a committed stale catalog with a new revision. Reject a late response after cancellation or replacement. Changed or returning definitions require fresh approval. Enabling requires a digest of the current impact preview.
- A repeated profile edit could interrupt live work. Only a changed profile fences a run and clears queued manual starts. Recovery pause removes grants, invalidates pending registry work and deletes unused shares.

See [operator instructions](../self-hosting.md#configure-the-company-through-owner-mcp), [the owner acceptance tests](../../server/tests/owner_setup.rs) and [the live test map](../live-parity.md).
