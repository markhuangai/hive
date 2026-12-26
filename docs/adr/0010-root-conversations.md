# 0010 · Keep root conversations with their Work tickets

For portable installations, [ADR 0020](0020-hosted-root.md) supersedes per-request Root conversations.

Accepted for [issue 8](https://github.com/markhuangai/hive/issues/8).

## Context

The [live company](0009-company-directory.md) already has a root board before any teams exist. The owner and a separately authenticated manager need one ordered record even when a client loses a response.

## Decision

Each owner request creates one Work ticket. The board, chat and bookmark read that same ticket. Both transports check the current principal before consulting receipts. Only this owner and the configured root participate.

```mermaid
flowchart LR
  A[Owner request] -->|create| B[To Do]
  B -->|owner adds context| B
  B -->|root claims oldest| C[In Progress with root next]
  C -->|root asks| D[In Progress with owner next]
  D -->|owner replies| C
```

A SQLite writer transaction allocates the board number and saves the immutable key, opening message, activity and receipt together. Ready time, issued number, key and ID break queue ties in that order. The claim activity identifies the attempt. The unique active assignment keeps the slot occupied through replies. Message position determines order even when timestamps coincide. In Manual, a new owner follow-up needs one fresh selection bound to the exact current claim and committed ordinary reply. Inline named questions use their own action; they do not manufacture a conversation turn. A non-native reply keeps the claim but does not create a fictitious native run.

Scope each write UUID to the owner and authenticated principal kind and ID. Compare the action, target and trimmed text before repeating any state-dependent checks. A retry recovers the original IDs. New intent needs a new UUID, even for identical text.

## Consequences

Refresh to see a separate client’s changes. A generic reconnect cannot settle an uncertain send. Keep the exact pending input in the owner's tab until confirmation or sign-out. Logs correlate decisions by ID without recording prose. See [client recovery](../../web/README.md) and [service operations](../../server/README.md). Team routing, escalations, completion and reviews remain separate work.

See [ADR 0011](0011-ticket-workflow.md) for live scheduling, review and visibility.

## Direct owner briefs and linked replies

If the owner authored the original top-level Root Work brief, Root can ask an inline question on that ticket. Blocking questions release its slot; nonblocking questions do not take away the turn. A targeted owner answer resolves only its named question. Multiple blockers, normal chat, independent escalation and existing links retain their separate meanings.

For a linked thread, Root's admitted original-ticket claim receives an exact **ticket_direction** instruction outside paginated history. It resolves against the latest committed owner reply. The owner can follow the linked thread to that origin attempt and generation, including uncertain or timed-out work, without asking Root to read another ticket or sending the answer again.
