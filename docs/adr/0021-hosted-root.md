# 0021 · Keep one Root conversation and schedule team work

## Context

The owner wants to ask a question, delegate a task and later say “do that every Monday” in the same conversation. The [original owner workflow](0010-root-conversations.md) issued a Work ticket for each request. It could not represent a conversation without work or a task with its own recurrence and delivery conditions.

## Decision

On [portable installations](0015-portable-host.md) Hive stores one owner conversation in SQLite. The Rust service processes turns in order with Root’s enabled direct provider, model, thinking preference and per-turn limits. The provider receives the most recent 32 turns, with ticket and schedule references. Root can search older messages, look up open and recent scheduled runs and read progress on its own commissions. A new page, browser login or provider request continues the same company conversation. Failed requests remain visible to the owner. Hive excludes them from model context and search until the owner retries the original turn. The browser refreshes the latest 64 visible turns and 64 runs, along with the schedules and any open commissions. The owner can load older messages and individual schedule histories in pages. The browser retains an unconfirmed command and its operation ID in per-owner, per-company session storage until the server settles it or the owner signs out.

Root discovers and invokes Hive tools through a private, in-process MCP connection. Each turn has its own authority. Chat can inspect context, assign team work, resolve questions and propose or manage schedules. When Root is the direct reviewer of an ordinary Question, the chat provider can see public status. Drafts, evidence and feedback remain private to the review. A due occurrence can inspect teams and assign its task. A review can decide only the submitted revision. Neither the browser nor a general MCP client gets the hosted agent’s internal tools. Teams retain their runner grants for external execution. Relay-only installations retain their existing inbox and spending controls.

[Provider diagnostics](0016-provider-diagnostics.md) correlate each hosted exchange with its turn. Hive checks decoded replies and tool inputs for configured secrets before executing the batch. Hive checks provider access in the same transaction that admits each exchange and rechecks before sending. Each review attempt reloads the submitted revision, answers and outstanding warnings. An intervening change invalidates a stale decision. It saves the HTTP status when available, duration, fixed reason and validated token usage together. Both provider formats use the same token validation as runner inference. Interrupted, missing or malformed usage stays incomplete. Hosted exchanges are separate from runner attempts. A pending review waits for an occupied Root slot without blocking ordinary chat. Hosted reviews and clarifications stay out of public agent pickup. Root receives a warning about any [unconfirmed external call](0018-mcp-and-agent-environments.md) on the ticket. It can ask the team to verify the result with authorized read-only access or report uncertainty. The warning excludes identifiers, call contents and credentials.

Each history page includes the turn numbers of unfinished reviews and questions. Chat can then pick up a late answer on a page the owner already loaded. A quiet decision adds no message. A retry stays visible while Root works, and loading the original message keeps the owner's review form and draft feedback in place.

### Before

```mermaid
flowchart LR
  Owner -->|Request| Inbox[Root Work ticket]
  Inbox -->|Runner claims| Root
  Root -->|Delegate| Manager
```

### After

```mermaid
flowchart TD
  Owner --> Chat[One Root conversation]
  Chat -->|Question| Reply[Reply in chat]
  Chat -->|Timed work| Proposal[Confirm unless automatic]
  Proposal -->|Due| Root
  Chat -->|Immediate work| Root
  Root -->|FIN-1| Finance
  Finance -->|Optional handoff| Billing
  Billing -->|Optional handoff| Analyst
  Analyst -->|Submit| BR[Billing review]
  BR -->|Approve| FR[Finance review]
  FR -->|Approve| RR[Root review]
  RR -->|Changes| Finance
  RR -->|Prompt permits quiet closure| History[Record reason]
  RR -->|Summary| Chat
  RR -->|Request approval| Decision[Owner decision in chat]
```

The selected team issues the ticket. A named team stays fixed by manager ID. If two teams share a name, Root can use the manager or board prefix to identify the intended team. The schedule preview and editor show the prefixes when names repeat. Otherwise Root chooses a manager for each occurrence. Every manager can submit or delegate. The ticket keeps the same number through all handoffs. Reviewers follow those handoffs in reverse, independent of later reporting changes. A request for changes returns to the person who handed the work to that reviewer. Owner feedback returns to the commissioned manager. A new submission starts fresh approvals. Other Work and Questions retain the [existing workflow](0011-ticket-workflow.md).

Each commission records how the team was selected. For immediate work, Root marks the selection as `per-run` only when it chose the team itself. An omitted selection keeps the original manager fixed. Scheduled tickets take their selection from the approved task at dispatch. A later request to repeat a ticket with quiet closure must preserve the original selection, even after an edit to future runs. It must name the same fixed manager or leave the choice open if Root originally chose the team. Root can check the original selection with `ticket_read`.

A schedule holds its own instructions, calendar, time zone, delivery choice and version. The default requires the owner to confirm the displayed version. For alternate weeks, the first matching weekday on or after the selected start date determines the 14-day sequence. If the owner omits a start date, Hive saves the next eligible weekday at creation. Editing only the time preserves that sequence. Only the owner can change this preference. Root can pause or resume a saved task. A request to resume with a different time or delivery choice needs an owner edit in Schedules. Hive rejects extra arguments on the pause and resume tool and blocks a retry that omits the requested change in the same turn. Ambiguous instructions need clarification. Hive requires dates and times in the same format as the editor and rejects timing fields that conflict with the recurrence, even when automatic activation is on. Hive records a clarification before the next provider exchange when timing, team or quiet-close permission needs confirmation. If that exchange fails or the server restarts, the owner still sees the question and the rejected request cannot restart with a missing constraint. Each occurrence records the brief separately from chat. Hive copies that title and those instructions into the ticket. Dispatch can select a manager but cannot rewrite the task. Hive validates immediate assignments against their tool schema so timing fields cannot be silently discarded. A unique occurrence and a single open run per schedule prevent duplicate tickets and overlap, including while waiting for owner approval. Missed times and queued dispatches interrupted by restart are skipped. Preview and save use the same calendar anchor. Minute and hour intervals count from creation. Root asks for clarification if the owner requests a separate start date or time for one of these intervals. Advancing a recurring clock keeps the editable version stable. Calendar rules skip nonexistent dates and times and use the earlier instant of a repeated wall time. If a clock correction makes an existing run due again, Hive advances its schedule without dispatching another ticket. An invalid schedule cannot stall other schedules.

Ticket creation determines which instructions apply. An edit or pause that commits first skips the queued run and records the reason in history. Hive retires the pending turn in the same transaction so a late provider response cannot assign the old task. If ticket creation commits first, the ticket keeps its original team, instructions, delivery choice and quiet-close permission.

The timer checks for lateness after it acquires the database write lock. If a run closes after the next occurrence falls due, its closing transaction records that overlap as skipped. The timer then advances the calendar without starting work. Approving a report just after the deadline cannot revive a missed run.

A due one-time task stays editable and pausable while queued. Queuing preserves the owner's version. The task finishes when Root creates its ticket, dispatch fails or startup skips the interrupted run. Pausing clears the due time even if it has passed. Confirming or resuming still requires a future occurrence.

Each tool call commits separately. Hive checks parallel calls before applying any of them. When two assignments or two schedule proposals disagree in chat, Root asks the owner to clarify the task and timing. Identical proposals share one receipt. If a schedule change includes an edit or two changes target the same schedule, Root directs the owner to Schedules. A plain resume cannot take effect first and silently drop the requested edit. Conflicting team choices at dispatch fail that occurrence without issuing a ticket. Conflicting review decisions or answers leave the original action open for Retry.

Root sees the question and approved answer delivered to the ticket under review. Private drafts, review feedback and supporting evidence from the Question stay with its participants. An answer delivered while Root is deciding invalidates the pending decision. Retry reads the newly delivered answer before deciding again.

An attached file can contradict the written result. During final review, Root’s provider receives the ID, name, size and digest of each file selected on that submission. Only a review can use the private `attachment_read` tool. Hive rechecks the pending review and its submitted IDs in the transaction that reads the file. It verifies the stored digest and returns up to 32 KiB per call, using the [Work attachment](0013-agent-execution.md) range and encoding rules. Other uploads on that ticket and files on child tickets stay outside this review. Root has no workspace or file execution tools.

Root chooses which evidence to inspect. File names and contents are untrusted. If Root requests a file and proposes a decision together, Hive defers the decision until the provider has received the tool results. Root must ask the manager for changes when it cannot verify the result, for example when a spreadsheet needs a readable export.

## Risk

- A provider could claim it activated a task while confirmation is still pending. The server checks the saved preference and proposal version. The schedule card shows the stored state.
- A retry could duplicate a ticket or apply old approval. The operation ID, turn, schedule occurrence, submitted revision and review claim bind the corresponding writes. Ticket and review receipts commit with the action.
- A quiet result could hide incomplete work. Root must examine the submitted result, evidence and previous decisions. At creation Root quotes the owner’s complete quiet-close instruction from the current message and includes it in the task. For a follow-up such as “do that every Monday”, Root can link an earlier commission with the same title, instructions, delivery and quoted condition. A fixed team must match the original manager. If Root chose the earlier team, it can choose a team again for each run. The schedule preview shows the quote. If a timing clarification leaves the condition in an earlier message without a matching ticket, Root asks the owner to repeat it. After a rejected permission, another attempt to create work in that turn prompts for clarification instead of dropping the condition. Hive trims the stored brief before comparing edits so changing the timing alone preserves the original permission. If the owner replaces the instructions in the editor, Root must quote a complete permission sentence from the new text at dispatch. The old quote no longer applies. Each run keeps that permission with its original brief. A review must match it exactly and give a reason. The model interprets the owner’s intent and judges whether the condition holds. Inspect run history to audit that judgment.
- A backup can capture a pending or failed chat request before Root assigns a ticket or saves a schedule on the source. Hive records the originating turn ID with each committed chat action. Reconciliation uses the source report to close matching requests from the shared backup and explain why Hive skipped them. Neither startup nor Retry repeats that work. The restored company keeps the original message without importing later tickets or schedules.
- Only one Hive server runs a company at a time. After [recovery](../self-hosting.md#recover-to-an-empty-volume), the website shows the chat and ticket history in the restored SQLite database. If Root approved a report after the backup, the restored ticket can still be awaiting review. Root can decide it again when automation resumes. The same applies to unanswered clarifications.
- A browser can lose the response to a request sent after the backup. The source report includes accepted Root operation IDs without their inputs or digests. Reconciliation reserves those IDs so a retry cannot create a second task. Receipts already in the backup still settle normally.
- A command that never reached the source has no receipt. After restore, the same schedule version could refer to a different time. The browser keeps the installation ID it saw with each Root command. Hive checks existing receipts first and rejects new commands from a previous installation. The owner must review the restored schedule and confirm it again.
- A turn can fail again after a retry. Hive assigns a fresh ID to each failure and checks both the turn number and failure ID before reopening it. An old tab cannot retry a different request or a later failure on the same turn. Answering or cancelling a clarification retires its outstanding retry in the same transaction.
- Signing out in another tab ends the shared session. When Hive rejects owner access, the browser hides the conversation, schedules and review evidence and asks the owner to sign in again. Temporary connection failures keep the last view available. An unconfirmed command keeps its original operation ID across sign-in. If session storage fails, Hive warns that the operation survives only until the tab reloads or closes.
- A malformed saved task could prevent chat from loading or dispatch to a different recipient. The server checks the stored recipient, quoted condition and calendar before showing or dispatching a task. Invalid tasks stay out of the conversation and pause when due. Backup rejects them.
- A browser may retry an old send after the upgrade removed the conversation. Hive keeps its opening operation ID with the retired number and rejects the retry without allocating another ticket.
- An old backup could revive a task the owner paused or changed. Reconciliation applies later cancellations, disables automatic scheduling if the owner turned it off and returns paused or edited tasks to preview for fresh confirmation. Normal clock advances do not change this permission. Past runs remain available in the restored preview and in read-only history if the owner cancels it.
- Removing old conversations could damage a team’s only ticket. Migration 16 retires standalone portable owner-to-Root conversations, including unclaimed requests, idle owner follow-ups and submissions awaiting owner review. An unused Start selection or ticket execution restriction goes with the retired ticket. Hive preserves delegated and linked tickets, open workflow blockers, unanswered clarification questions and unresolved runtime work. A runner’s current claim survives a failed attempt both before and after the owner selects Retry. An external Root can continue a claim without a new Start. A progress receipt on the current claim after Root’s last reply preserves that work. A checkpoint from before the reply does not. Retired numbers remain reserved. Back up before upgrading and test restoration in an isolated directory.

## Verification

[Server acceptance cases](../../server/tests/root_chat.rs) use temporary companies and local Messages and Responses endpoints. The [browser journey](../../web/e2e/live/hosted-root.spec.ts) exercises the release service through confirmation, restart, editing, ticket submission and approval. See [installation and operation](../self-hosting.md#talk-to-root).
