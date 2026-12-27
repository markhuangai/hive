# 0011 · Schedule and review live tickets in SQLite

[ADR 0021](0021-hosted-root.md) extends this workflow for tickets commissioned in Root chat.

## Context

[Root conversations](0010-root-conversations.md) need to survive movement across teams. Two boards can both issue number 1. Separate HTTP and MCP clients can race to claim one action or retry a decision after losing the response.

## Decision

Schema 5 preserves the issuing board, number and key. A ticket also has a current board. Delegation changes its location and assignee. Separate Work and Questions get new keys with immediate parent links. Completing a child leaves the parent's decision with its assignee and reviewer.

Use a single SQLite writer transaction for a command, including eligibility, history, receipt and any linked effects. Compare the principal's operation UUID and normalized intent before mutable preconditions. Replays return original identifiers and freshly authorized detail. This serializes writers, so external work stays outside the transaction.

After pickup, only the current assignee can update the work, delegate it or submit a result. Hive blocks general owner replies during execution. A requested answer or review stays with its named respondent. In a retained Root conversation an agent reply allows the owner to follow up again. **Cancel attempt** and **Retry work** control runner execution and preserve the original instructions.

Assignments retain original ready time. Reviews enter at submission and directions enter at arrival. Break ties by number, binary key, action kind and ID. A manager shares one slot across boards and actions. Lowering specialist Scale preserves active attempts until they drain. A blocking request releases its slot immediately. Clearing the last named wait requeues the original action at its original priority and requires a fresh claim.

```mermaid
flowchart LR
  A[Ada] -->|request| B[Avery]
  B -->|dispatch| C[Finance Question]
  C -->|Maya delegates same key| D[Ben]
  D -->|submit| E[Maya reviews]
  E -->|changes| D
  E -->|approve| F[Deliver one answer to origin]
```

Recheck pending routes on reporting edits. Cancel invalid pending requests and clear only their own waits so the requester can choose again. A manager can ask a sibling team or their own manager directly. Brief clarifications return to the author. In live Hive, answering or forwarding a brief requires the manager’s shared slot, even when the browser prototype permits an immediate response. Escalations move one manager at a time. Only the root opens an owner thread. An owner reply queues a linking action that the root must claim before resolving the clarification.

Apply [the review rules](0007-ticket-handoffs.md) to immutable submissions. Work needs evidence. A Question needs a written answer. The current direct manager reviews each submission, with the owner reviewing the root. A reporting edit moves queued and paused reviews and invalidates active review attempts. Decisions require both the revision and its current review claim.

Only the submitting respondent and authorized direct reviewer can read a Question revision, its evidence or its feedback. Check each revision separately, including on replay. Other participants can follow status and queue position. Approval publishes only the answer on the origin, records one unique delivery and clears the matching wait in the same transaction. Logs carry identifiers and counts without business text.

## Recovery

Stop the service and back up the entire data directory before upgrading. If migration fails, keep the database for forward repair or restore a complete backup and matching binary while stopped. Restoring loses later writes. Never downgrade a live database.

## Start mode and occurrence

An agent has one revisioned **Automatic / Manual** setting, independently of a binding. The owner can select any ready Manual assignment, review, clarification or dispatch without being forced to start the oldest unselected action. A selection is an idempotent receipt for that exact occurrence, not a claim, execution slot, authorization or result. Claim or retained-turn reservation consumes it in the same transaction. Failed transactions preserve it.

The owner manages open work on the board. Filtering by agent uses that agent’s actions across teams, including reviews and retained claims. Group actions by ticket so that one card can offer the correct Start for each occurrence. Keep configuration on the agent profile. Filtering or expanding a column never changes scheduler order.

Before ranking in either scheduler branch or HTTP/MCP pickup, exclude unselected Manual work. No ordinary restart discards a still-current choice. Changing the mode does not interrupt active work. Reroute, blocking, denying, replacing, cancelling or recovery pause invalidates the affected choices. Explicit **Retry** targets the next generation of the already checked claim; **Resolve** and **Cancel** never start a new generation.

## Waiting for child Work

A manager can use [one request for several required children](../../server/README.md#wait-for-approved-work). Require acceptance criteria on each grouped brief. Validate every brief against the same active Work claim and organization snapshot. Commit all children, one named wait per child, one parent pause and the ordered receipt together. Repeating a single blocking handoff would lose the claim on the first call. Separate registration could leave the parent waiting on an incomplete list.

**Before**, one required child released the manager’s slot. Independent children let the parent continue.

```mermaid
flowchart LR
  A[Manager] -->|Independent child| B[Parent continues]
  A -->|One blocking child| C[Parent waits]
  C --> D[Review child] -->|Approve| E[Parent ready]
```

**After**, both choices remain available. A group can exceed runner capacity. The existing queue applies ready time, Scale, start mode, authorization and free slots to work and reviews. A waiting parent uses no running session. The manager can take other assignments, answer clarifications or handle escalations. A child manager can open its own group.

```mermaid
flowchart TD
  A[Manager creates required children] --> W[Parent waits]
  A --> Q[Queue eligible work]
  Q --> B[Specialist A]
  Q --> C[Specialist B]
  B --> R[Direct manager reviews each revision]
  C --> R
  R -->|Changes| X[Return only that ticket to its assignee]
  X --> Q
  R -->|Approve| D[Clear that named wait]
  D --> G{Any blockers left?}
  G -->|Yes| W
  G -->|No| S[Fresh parent claim at original priority]
  S --> T[Reconcile results and submit]
  T --> U[Supervisor review]
```

A failure or change request leaves the wait open. Existing approvals survive corrections. The last approval and release share one writer transaction, so concurrent decisions cannot resume the parent twice. Resumption follows the parent's start mode. The parent needs its own submission and review.

Ticket Detail groups the latest required work by the requesting actor and operation UUID recorded in the parent history. This preserves progress across restarts, distinguishes earlier stages even at identical timestamps and excludes independent tickets. The existing wait ledger controls eligibility. No additional group table or polling job is needed.

The requester and owner can see the approved Work result, its supporting notes and links, and the file metadata from that exact submission through the parent. This lets the fresh manager session reconcile sources while its tools remain scoped to the parent. The files stay on the child. Scoped agents do not gain access to another ticket's tools, file contents or private Question drafts. Schema 12 extends the wait ledger, preserving existing IDs and ordering.

Several valid submissions can exceed the native launch limit together. Counting eight children per history page alone cannot prevent this. Native prompts and MCP replies keep the result and file references, with a [parent-scoped evidence cursor](../../server/README.md#wait-for-approved-work) for large sets of notes and links. Each read matches the revision against the caller's current view of the parent before history paging. A cursor grants no additional access.
