---
status: accepted
---

# Claim each named agent's work in original ready order

An SME has one identity and Scale concurrent execution slots. Managers keep one slot. A claim takes the oldest ready ticket assigned to that identity on its current team board. The original ready timestamp starts at ticket creation and survives handoffs, messages and returns to To Do. Equal timestamps use the issued number and then the unique key. The board, pickup and agent detail use the same ordering rule across issuing prefixes. Owner chat retains its issued-number order.

The browser store validates the actor, current team, targeted ticket, ready order and active capacity in one IndexedDB transaction. It saves the In Progress state, claim activity and operation receipt together. The unique claim activity ID identifies the execution attempt. Retrying an operation reports its original attempt without claiming again. A stale targeted claim reports the winning attempt instead of taking another card.

Lowering Scale saves the requested target and keeps all active tickets. Occupancy comes from those persisted attempts across all boards. Excess occupancy is draining. At or above the target no new work starts. At Scale 1, two active tickets drain to one full slot and then to one available slot. Agent detail shows all active tickets under Now and the next assigned ready ticket under Next, including while capacity is full.

```mermaid
flowchart LR
  A[Two active at Scale 2] -->|Owner saves Scale 1| B[Two active and draining]
  B -->|One finishes| C[One active and full]
  C -->|Last finishes| D[Zero active and ready]
  D -->|Claim oldest assigned ticket| C
```

Schema v5 adds original ready timestamps and links active states to existing claim history. An inconsistent legacy claim aborts the upgrade and preserves the earlier database. Keep valid keys, counters, threads, receipts and diagnostic history intact. Use a forward fix after a committed upgrade.

This refines the single-ticket wording in [conversation tickets](0002-conversation-tickets.md) to one ticket per replica. It preserves [manager-routed assistance](0005-manager-routed-assistance.md) and [direct-manager approval](0003-direct-manager-approval.md). Work submission, review and blocking conversations are subsequent slices. Until then, acceptance tests simulate their completed state transitions in isolated browser storage and use real pickup operations afterward.

[Browser setup and diagnostics](../../web/README.md) · [Source issue #15](https://github.com/markhuangai/hive/issues/15)

See [ADR 0011](0011-ticket-workflow.md) for live scheduling, review and visibility.
