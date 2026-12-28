---
status: accepted
---

# Keep provider access on the Hive host and hand off files on Work tickets

[ADR 0022](0022-provider-usage.md) supersedes the pricing and spending controls described here.

[ADR 0014](0014-native-runners.md) supersedes the execution path described here.

[ADR 0012](0012-live-runtime.md) introduced an optional Claude runner. A larger company may need more execution capacity or use the same model identifier with different providers. Workers can join over HTTPS without accepting inbound connections. The owner chooses where a key may be used independently of which machine runs an assignment.

## Authorization and cost

Rust owns claim order, Scale, review authority and durable outcomes. SQLite reserves the agent slot, compatible worker capacity and attempt together. The host retains the recovery key, encrypted provider values and local service credential. Workers receive only their assigned context, permissions and scoped attempt authority. Treat each worker as trusted with that content. Revocation stops new operations but cannot recall a prompt, file or admitted request.

```mermaid
flowchart LR
  A[Ready Work] -->|Reserve| B[Hive and SQLite]
  B -->|Scoped attempt| C[Local or remote worker]
  C -->|Inference| D[Host relay]
  D -->|Check each send| B
  D -->|Approved key and model| E[Selected HTTPS provider]
  C -->|Ticket or file operation| B
  C -->|Authorized workspace call| F[Private tool service]
  B -->|Submitted revision| G[Direct manager]
```

The owner must explicitly select a key, approve its destination and grant access. A binding can request any thinking level defined for the selected provider. Model metadata is advisory because a gateway alias may omit capabilities or report them incorrectly. Provider default leaves the choice to the CLI. The owner can [test the selected settings](../self-hosting.md#test-a-portable-provider) through the host relay before saving. This fixed greeting uses the same authorized destination and key without starting an attempt or granting tool access. An ordinary edit applies on the next attempt. Lost access, key rotation and destination changes invalidate further uses of the saved authorization.

Claude uses the SDK estimate. Chat Completions uses reported token counts and a price pinned at reservation. The same model name can have different prices at two providers. The owner selects a models.dev provider and model for the exact wire ID or supplies an override. Hive fetches the public catalog only on request. A failed refresh leaves saved prices intact. Missing rates block automation. Explicit zero is valid. A final request can exceed the estimate. If usage is unavailable or inconsistent, further inference stops.

## Tools and durable effects

An owner sets file, web and shell rights. Each effective permission is bounded by the instance, agent, ticket and attempt. A later grant cannot expand a running assignment. Both adapters use the assigned MCP inventory. The runner checks calls at execution and requests a Rust decision before performing an external operation. Isolated scratch expires with the attempt. A missing tool result remains uncertain in history.

An assignee may explicitly attach a selected file before delegation. Immutable bytes and a digest receipt belong to that Work ticket. They survive delegation to another host. Publishing a file leaves the handoff counters, submission requirements and [direct-manager review](0003-direct-manager-approval.md) intact. A claimed handler can read the file as ticket content. Saving a fresh copy requires read-write Files permission. Historical participants, child tickets and Questions inherit no access.

## Failure and recovery

Liveness, process generation, claim and attempt authority are checked independently. A report describes execution. Only the authorized ticket transaction can submit work. A committed outcome survives a lost exit report. Where execution remains uncertain, the owner must inspect the evidence, record a resolution and explicitly request a retry.

Schema 8 preserves historical Claude work and leaves dormant Chat Completions bindings off. Backup verifies file digests and stored settings. Source pause and restore invalidate worker credentials, sessions and live attempt authority. Reconciliation applies later restrictions before the owner resumes and enrolls workers again. Use the [operator procedure](../self-hosting.md) and a matching stopped backup for rollback.

[Portable hosting](0015-portable-host.md) qualifies this decision for new YAML installations.
