---
status: accepted
---

# Track cross-team conversations as linked tickets

The contact policy below is superseded by [manager-routed assistance](0005-manager-routed-assistance.md). SMEs work through their own manager, and sibling managers coordinate cross-team requests. The linked-ticket and approval rules continue to apply.

A working agent or a manager reviewing work decides when to ask a colleague for help. The planned Model Context Protocol (MCP) directory tool lists the agents they can contact across teams, so they can choose a real recipient when a question arises.

Opening a conversation creates a ticket on the recipient’s team board. Replies stay in that thread. If the question arose from another ticket, the two tickets link to each other so the owner can trace the exchange.

Each replica works on one ticket at a time. An SME’s Scale sets its concurrent capacity under [ordered replica pickup](0006-replica-pickup.md). Its team board shows its current ticket, what it will pick up next, and what is waiting. When a requester needs an answer to continue, its ticket stays visible and releases its work slot. The requester can take another ready ticket and resume the original when the approved answer has arrived and it is free.

```mermaid
flowchart LR
    Q[Question ticket] -->|Recipient is free and queue is empty| W[Recipient works on question]
    Q -->|Recipient already has work| B[Behind existing tickets]
    B -->|Question is next and recipient is free| W
    W -->|Submits answer| R[Direct manager reviews]
    R -->|Approves| A[Requester receives answer]
```

[How ticket approval works](0003-direct-manager-approval.md)

See [ADR 0011](0011-ticket-workflow.md) for live scheduling, review and visibility.
