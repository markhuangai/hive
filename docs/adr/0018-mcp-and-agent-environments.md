# Share MCP connections and start each attempt in a fresh environment

An owner needs to connect a service once, limit each agent’s tools and give a developer enough access to push a branch. A shared CLI home can silently carry a login into the next assignment. Publishing every external tool directly can exhaust the runner’s 64-tool inventory before it receives its ticket tools.

## Decision

Extend the [portable host](0015-portable-host.md) and its matched [native workers](0014-native-runners.md). Keep the separate provider relay installation unchanged.

```mermaid
flowchart LR
    Codex[Personal Codex] -->|Browser consent| Owner[Hive owner MCP]
    Runner[Managed attempt] -->|Attempt credential| Tools[Direct ticket tools]
    Runner -->|search_tools and call_tool| Hive[Hive registry]
    Hive -->|Connection credential| Service[External MCP]
    Portal[Owner portal] -->|Grants and exclusions| Hive
    Portal -->|Agent profile| Server[Hive server]
    Server -->|Selected environment bindings| Runner
```

Personal Codex uses the portal password and explicit owner consent, a validated loopback redirect, S256 PKCE and renewable, revocable access to Hive’s MCP resource. Hive acts as the OAuth client for a separate outbound browser login. The callback returns to the portal origin and finishes through the authenticated API. Outbound credentials stay on the server. A shared login means external actions use that account’s privileges.

Count the two external tools inside the existing direct limit. Search filters before paging. Call uses an opaque identifier scoped to the attempt and tool revision. On first discovery enable all tools, with no agents assigned. On subsequent complete discoveries, retain decisions only for unchanged definitions. Ignore incomplete results and pause access to the connection. A global block overrides saved agent permissions. Preview who would gain access before enabling a tool and reject stale decisions.

Keep registry changes and operation receipts in SQLite. Store the encryption key beside the portal configuration, outside the database and worker mounts. The browser retains only an operation ID and expected revision for recovery. Agent setup scripts are ordinary configuration. Owners bind secret values separately.

Reuse verified, pinned [installer artifacts](../../installers/README.md) across attempts. Each attempt has its own home, workspace and temporary files. Run optional setup once before launching the CLI. A failed setup stops execution. Hive owns local cleanup and quarantines a slot when cleanup cannot be confirmed. This preserves the [fresh session model](0014-native-runners.md) without repeating package downloads or maintaining a per-agent image.

## Risk

- A previously reviewed tool can acquire different behavior. Disable additions, changed definitions and returning tools until reviewed. Recheck grants at dispatch and reconcile uncertain external effects before retrying.
- Every runner the owner authorizes for an agent, including future approvals, can receive its bindings. A GitHub token can authorize a push even when the corresponding MCP tool is blocked. Limit credentials upstream, rotate exposed values and [omit sensitive provider responses](0016-provider-diagnostics.md) from logs.
- Restoring a snapshot could reinstate withdrawn privileges. A recovery pause clears profiles and OAuth grants, disables connections, marks catalogs stale and leaves admitted calls uncertain. Review later changes and rebuild access explicitly.

See [operator instructions](../self-hosting.md#connect-an-external-mcp-server), [backup and recovery](../self-hosting.md#move-a-portable-company) and the [live test map](../live-parity.md#shipping-feature-and-mcp-coverage-matrix).
