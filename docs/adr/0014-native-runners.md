---
status: accepted
---

# Run fresh CLI sessions on enrolled workers

[ADR 0022](0022-provider-usage.md) supersedes the pricing and spending controls described here.

This decision supersedes the execution paths in [0012](0012-live-runtime.md) and [0013](0013-agent-execution.md). It preserves [ticket scheduling](0011-ticket-workflow.md), [Question privacy](0002-conversation-tickets.md) and [direct-manager approval](0003-direct-manager-approval.md).

## Execution and authority

A worker stays online between attempts. Each attempt gets a new process, identity, home and workspace. Run one CLI variant per worker and configure concurrency separately from agent Scale. The server matches the build revision and worker protocol before assigning work. Use a dedicated worker socket locally and verified HTTPS remotely.

```mermaid
flowchart LR
  W[Worker] -->|Poll and report| H[Hive]
  H -->|Authorized ticket brief| W
  W -->|Start fresh process| C[Claude Code or Codex]
  C -->|Scoped requests| W
  W -->|Progress and selected files| H
  H -->|Authorize each inference| R[Host relay]
  R -->|Provider key| P[Approved endpoint]
```

Distinct Linux user IDs leave other processes’ command lines visible through procfs. Require Landlock filesystem enforcement for each unprivileged CLI and its descendants, including a real enforcement check before advertising capacity. Keep the reaper outside those restrictions. Refuse startup if existing scratch data cannot be attributed to a stopped session. Manual operation and the host relay have no Landlock dependency.

Claude Code uses Messages and Codex uses Responses. Keep Chat Completions settings visible for migration. Review the endpoint, key, price and model before enabling execution. The owner separately authorizes a compatible enrolled runtime identity and named agent, including native scratch commands and network side effects. Enrollment, binding, **Start**, an absent historic grant, and earlier sandbox permissions do not authorize these effects. No per-host or command allowlist is implied by this coarse runtime mode. The server rechecks the authorized installation, current enrollment, agent, harness, scope revision and ticket restrictions before sending work or launching it. The host alone holds provider credentials. Deliver only explicitly granted environment values to a session at launch. Native commands and outbound requests can disclose those values. Isolate mutually untrusted workloads on separate hosts.

A fresh session reads its instructions, decisions, approved feedback and deliverables from Hive. Save progress and confirm required uploads before handoff. Only a committed ticket operation establishes the outcome. Reconcile ambiguous effects before retrying. Release a slot after descendants exit and scratch removal succeeds. Quarantine it if either check fails.

Claude Code can start a nested Messages request before the original stream ends. Portable installations wait for the original usage receipt. Each observed client tool call permits one matching helper request. `WebFetch` permits a summary with no tools. `WebSearch` permits only the pinned CLI's single provider-hosted `web_search_20250305` tool named `web_search` with `max_uses` set to 8. The CLI can include either an allowed or blocked domain list, which Hive forwards unchanged. Track the two counts independently within the attempt. Both helpers consume the same turn and time budgets, cannot call client tools and cannot end the main conversation. A new main request replaces any unused allowance and requires the full assignment inventory.

Buffer the bounded search helper response until its usage is confirmed. Some compatibility providers return a client `web_search` call in place of hosted results. For that single call with a complete tool stop and usage, return a `web_search_tool_result_error` with code `unavailable` to the CLI. Never forward the call or its arguments for execution. The agent decides whether to use another source or escalate within the remaining turns. Reject mixed calls and incomplete streams. Pass actual hosted results through unchanged.

Publish the server and both runner variants together after eligible main builds. Promote tested digests manually. Install an official verified Claude binary at deployment and record the resolved version even when requesting latest.

When creating a team manager or SME, the owner can confirm several named runners together. Preselect the compatible, online runners with workspace and shell access. Bind confirmation to the selected IDs, harnesses, worker epochs and native mode. Recheck each in the same transaction as agent creation so a replacement pairing cannot inherit a stale choice. If any selection is stale, save neither the agent nor its grants. Each grant can be revoked independently. A later enrollment requires its own approval.

## Major-version baselines

Keep published migration checksums immutable throughout a major version. A new major gets a fresh-install baseline and a separate upgrade path for every released schema of its immediate predecessor. This bounds the active chain while retaining the data transformations that an early installation needs.

For v2, verify the v1 schema and migration history before writing. Apply the remaining v1 transformations for that source, migrate the data to v2 and record the v2 baseline. Require fixture tests for every released v1 schema, including data preservation and parity with a fresh v2 database, before retiring scripts from the active chain. Keep historical sources in their release tags.

Refuse a v1 database on v3 before any write. Tell the operator to upgrade through v2 first. Keep the current SQLx chain intact until the first major transition.

Take a stopped backup before upgrading. Restore snapshots with the matching application, schema and migration history. For rollback, restore the pre-upgrade backup with its original images in an isolated target. Keep automation paused during recovery, reconcile uncertain work and later denials, and require fresh enrollment and runtime authorization. Do not carry a grant across a different installation, runner identity, agent or harness. Neither broad RC.4 workflow flags nor historical launches are evidence of the exact new scope, so schema 11 requests fresh authorization. An archived retry remains visible for inspection or a new owner decision; recovery does not replay it.

[Portable hosting](0015-portable-host.md) qualifies this decision for new YAML installations.

## Completing a clarification

A manager can advise the assignee using the Hive directory and the original Question target when that target still reports to the assignee. Delegation requires the assignee's own current claim. Only the respondent decides whether to resolve or escalate.

An Automatic clarification can receive one reminder before the attempt ends. The worker must confirm a clean CLI exit and a terminal provider response with no tool activity beyond ticket reads. After the worker replaces the workspace and writes the new CLI configuration, Hive checks the live claim, unchanged Automatic mode, grants, outstanding clarification, usage and remaining limits. A grant withdrawn before admission prevents launch. A denied or unconfirmed reminder preserves the completed turn and its usage unless the attempt was cancelled or expired. The worker starts the process immediately after admission. As with the initial launch, withdrawal after admission can race process startup. Hive cannot recall a delivered secret. For immediate invalidation, revoke or rotate it at the service that accepts it. The reminder uses fresh scratch space under the same attempt, slot, deadline, budget and turn count. The worker logs the continuation and Hive records a `runtime.followup` event. Only a committed direction advances the ticket.

Manual actions, owner reply imports, interrupted calls and possible side effects get no reminder. If the agent still exits without committing, the attempt fails with `no-submission`. A finished failure still needs an explicit retry.
