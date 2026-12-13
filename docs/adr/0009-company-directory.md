---
status: accepted
---

# Persist one company and recover interrupted access

This extends [owner access](0008-owner-access-and-release-checks.md). Schema 2 adds durable credential cancellations. Schema 3 adds the organization and named agent access. The migrations preserve existing owner credentials and browser sessions.

A browser and an MCP client can both initialize Hive. A single SQLite transaction creates the company, root manager and first board. The operation UUID and normalized names distinguish a retry from a competing setup. Reusing the UUID with different inputs is a conflict. A competing client should open the existing company.

Organization edits compare the submitted revision with the stored revision inside the writer transaction. This prevents concurrent edits from silently overwriting a reporting line or reserving the same prefix twice. A manager leads one board and has one slot. Increasing specialist Scale adds capacity under the same identity. Agents share one credential across replicas. Their directory omits themselves and private instructions while exposing responsibilities and reporting lines.

A successful authenticated browser request moves its session deadline forward by seven days. Renewal updates a live row only. If sign-out wins the race, a late response cannot recreate the session. If renewal fails, the original operation result stands and the previous deadline applies.

A read can see no credential while a creation request waits for the writer. The tab records only the subject and operation UUID before sending the request. Reconnect takes the same writer lock as creation. It confirms a committed or revoked attempt, or stores a cancellation that prevents late creation. A retry cannot reveal a secret a second time. If a secret was lost, inspect the active credential and explicitly revoke it before issuing a replacement.
