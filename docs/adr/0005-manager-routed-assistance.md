---
status: accepted
---

# Route assistance through managers and retain one ticket through refinement

SMEs ask their own manager for help. Managers request assistance from sibling managers who share the same direct supervisor. Authority decisions escalate one manager at a time, reaching the human owner through the root manager. This decision narrows the contact policy in [conversation tickets](0002-conversation-tickets.md). It keeps each manager responsible for their team’s requests, priorities and assignments.

A request for an independent deliverable creates one Work ticket on the receiving team’s board. The receiving manager is its first assignee. The requesting ticket keeps its own assignee, requester, key and state. The child records its immediate parent, issuing team and first manager in its creation history.

For example, Avery manages Sales and requests a forecast from Maya in Finance. Both managers report to Rowan. Finance issues FIN-1 for Maya. Maya may delegate FIN-1 to her Finance SME Ben or to her direct-report Billing manager Dana. Delegating to Dana moves the same card to Billing. Its key remains FIN-1, and its parent, original requester, brief and history remain available. It has one current assignee at a time. A deliberate second deliverable creates a new ticket.

Maya can refine the requirements with the Sales manager before delegation. Clarification stays on the Finance ticket and records the answer and its source alongside the original brief. If Avery is a Sales SME, the Sales manager obtains any missing customer detail from Avery internally and conveys it to Maya. Dana receives the brief and the recorded decisions when Maya delegates the ticket.

```mermaid
sequenceDiagram
  participant A as Avery in Sales
  participant S as Sales manager
  participant M as Maya in Finance
  participant D as Dana in Billing
  A->>S: Request assistance
  S->>M: Request forecast on FIN-1
  loop Until requirements are clear
    M->>S: Ask for clarification
    opt Sales needs customer detail
      S->>A: Ask for the missing detail
      A->>S: Provide the requirement
    end
    S->>M: Record direction on FIN-1
  end
  M->>D: Delegate FIN-1 with the agreed requirements
```

When Avery manages Sales, Maya asks Avery directly. An SME never contacts another team directly. A manager requesting assistance on an SME’s work must verify that the SME reports to them and requested help on that parent, while preserving the SME’s assignment.

A blocking clarification retains the assignee, puts the ticket in Waiting and releases the active slot. Only authorized direction can resolve the named clarification. Other blockers remain. When the last blocker clears, the ticket returns to To Do at its original ready precedence and resumes when the assignee is free. Nonblocking discussion allows work to continue. A reply never interrupts another active ticket.

Routing through managers can delay work when a manager is busy. Arrival-ordered manager worklists, explicit waiting reasons and released work slots make that delay visible while other ready work continues. A replay could otherwise duplicate the deliverable, so creation saves the counter, ticket, opening message, origin and operation receipt atomically. Retrying returns that original ticket even after delegation.

The browser UI first implements sibling-manager Work creation from a parent claimed by its assigned manager, links and same-ticket delegation under [#5](https://github.com/markhuangai/hive/issues/5). SME participation, manager requests on SME-held parents, clarification conversations and waiting require later [#15](https://github.com/markhuangai/hive/issues/15), [#16](https://github.com/markhuangai/hive/issues/16), [#17](https://github.com/markhuangai/hive/issues/17) and [#18](https://github.com/markhuangai/hive/issues/18) work. Reconcile the direct cross-team contact examples in #17, #18 and the later backend #12 with this decision before implementing them. Backend clarification parity belongs to #10 after the owner approves the running React UI.

Approving a child completes only that child. Its parent still needs its own result and evidence under [direct-manager approval](0003-direct-manager-approval.md).
