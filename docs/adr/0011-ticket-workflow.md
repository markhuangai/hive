# 0011 · Schedule and review live tickets in SQLite

[ADR 0021](0021-hosted-root.md) extends this workflow for tickets commissioned in Root chat.

## Context

[Root conversations](0010-root-conversations.md) need to survive movement across teams. Two boards can both issue number 1. Separate HTTP and MCP clients can race to claim one action or retry a decision after losing the response.

## Decision

Schema 5 preserves the issuing board, number and key. A ticket also has a current board. Delegation changes its location and assignee. Separate Work and Questions get new keys with immediate parent links. Completing a child leaves the parent's decision with its assignee and reviewer.

Use a single SQLite writer transaction for a command, including eligibility, history, receipt and any linked effects. Compare the principal's operation UUID and normalized intent before mutable preconditions. Replays return original identifiers and freshly authorized detail. This serializes writers, so external work stays outside the transaction.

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

A manager can choose `blocking: true` when creating child Work. The requester then gives up its slot and waits for approval of that child. This avoids polling and allows the requester to handle a review or escalation while it waits. Independent children remain the default. A request for changes keeps the wait open. Approval and release of the matching wait share a transaction, including the normal check for any remaining blockers. The parent gets a fresh claim under its own start mode. It still needs its own submission and review.

```mermaid
flowchart LR
  A[Manager commissions Work] -->|Independent| B[Parent continues]
  A -->|Blocking| C[Parent waits]
  C --> D[Child review]
  D -->|Changes| E[Child revised]
  E --> D
  D -->|Approval clears last wait| F[Parent ready with approved result]
```

The requester and owner can see the approved Work result and the metadata of files on that exact submission through the parent. The files stay on the child. Scoped agents do not gain access to another ticket's tools, file contents or private Question drafts. Schema 12 extends the wait ledger, preserving existing IDs and ordering.
