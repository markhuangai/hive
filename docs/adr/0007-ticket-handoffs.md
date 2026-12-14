---
status: accepted
---

# Unify Work reviews, manager-routed Questions, and same-ticket clarifications

This decision refines [manager-routed assistance](0005-manager-routed-assistance.md) and completes the Phase 1 browser UI handoff rules from [direct-manager approval](0003-direct-manager-approval.md) and [ordered replica pickup](0006-replica-pickup.md).

## Work reviews and unified manager worklists

- Submitting a Work ticket requires a nonblank written result and at least one supporting evidence item: an `http:` or `https:` link without embedded credentials plus a nonblank label, and/or a plain-text/Markdown note rendered as escaped source.
- Each submission is stored immutably in `ticketRevisions` keyed by ticket and revision number, moves the ticket to **In Review** (`queued`), releases the assignee's active slot, and enqueues one review for the assignee's direct manager (or the human owner for root-owned work).
- Managers share one active slot across all boards and one arrival-ordered worklist comparing `originalReadyAt` for `To Do` assignments against `submittedAt` for queued reviews (breaking ties by ticket number, key, item kind, and ID).
- Only the active reviewer may decide the current revision. **Approve** moves the ticket to **Done** and is final at any depth without auto-submitting its parent. **Request changes** requires nonblank alignment guidance, records it on the thread for Work tickets, and returns the ticket to **To Do** on the assignee's current board with its issued key, history, and `originalReadyAt` intact.
- Editing an agent's reporting line atomically reroutes open reviews to the new direct reviewer, revokes any previous review claim, and keeps paused reviews paused until their blockers clear.

## Manager-routed Questions and draft privacy

- Under [ADR 0005](0005-manager-routed-assistance.md), SMEs do not open cross-team Questions directly. An SME discovers any colleague once in the directory (regardless of Scale) and records a Question request to their own direct manager; that manager verifies the reporting line and dispatches one Question ticket to the sibling team's manager, preserving the initial requester and origin.
- A manager can dispatch directly to a sibling team or to their own direct manager (including the root manager, whose answers are reviewed by the human owner). Unsupported routes are marked unavailable in the directory and rejected in storage.
- A blocking Question request immediately moves the originating ticket to **Waiting**, releases the active work or review slot, and holds a named `TicketBlocker` through dispatch until approval. Nonblocking Questions leave active work uninterrupted.
- Unapproved Question answer drafts, optional evidence, and private change-request feedback are authorized at read time in `WorkspaceStore` and exposed only to the respondent and the assignee's current direct reviewer. Public views and diagnostic exports expose only review status, reviewer identity, revision number, and queue position.
- Approving a Question atomically marks it **Done**, records one unique `DeliveredAnswer` in `ticketDeliveries`, appends the approved answer once to the originating ticket, resolves only the matching named blocker, and resumes the originating ticket (`To Do` at `originalReadyAt` or queued `In Review`) only when zero open blockers remain.

## Same-ticket clarifications and escalations

- Clarifications retain the ticket's key and assignee. **Brief clarifications** route to the most recent delegator or original brief author, and managers may answer or forward upstream without occupying a second work slot.
- **Authority and conflict escalations** move one reporting edge per hop (`SME → manager → higher manager → root manager`). Only the root manager may open a linked escalation thread in **Talk to ‹root manager›**, and the root manager links the owner's reply back to resolve the named clarification.
- Each blocking Question or clarification creates an independent named blocker. Resolving one clears only that blocker (`2 → 1 → 0`), keeping all other waits intact.

## Schema and diagnostics

- IndexedDB schema v6 adds `ticketRevisions`, `ticketBlockers`, `assistanceRequests`, `ticketDeliveries`, and `ticketClarifications` while retaining v1–v5 migrations and preserving existing records.
- `ticket.submit`, `ticket.review`, `ticket.question`, `ticket.clarification`, and `organization.edit` emit structured INFO/WARN/ERROR events using stored identifiers, counts, states, and codes only, excluding user-typed prose, drafts, evidence contents, and URLs.

See [ADR 0011](0011-ticket-workflow.md) for live scheduling, review and visibility.
