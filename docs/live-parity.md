# Live UI journey map

The [Playwright suite](../web/e2e/live/) exercises the packaged service with temporary SQLite storage. Each agent uses a separate credential. The owner stays signed in as the owner.

| Accepted journey | Live proof |
| --- | --- |
| First sign-in, recovery and workspace navigation | [Owner access](../web/e2e/owner-access.spec.ts) checks three viewport widths, local fonts, theme, keyboard navigation, two-tab enrollment and the manager action. [Portable settings](../web/e2e/live/portable.spec.ts) covers file saves and password changes. |
| #1, #3, #6, #7 · enrollment, simultaneous setup, recovery, persistent company, nested teams and Scale | [Owner access](../web/e2e/owner-access.spec.ts) and [company directory](../web/e2e/live/company-directory.spec.ts) cover startup, stale edits, cycles, revocation, independent clients and restart. |
| #2, #8 · independent conversations, uncertain delivery, drafts, phone, keyboard, board, full page and drawer | [Root conversations](../web/e2e/live/root-conversation.spec.ts) and [Teams](../web/e2e/live/teams.spec.ts) cover late reads, reauthentication, focus and theme persistence. |
| #15, #26 · ready order, capacity, current activity, drains and stale reads | [Teams](../web/e2e/live/teams.spec.ts) compares the chart, reporting lines and agent-filtered board. [Agent history](../web/e2e/live/agent-attempts.spec.ts) checks collapsed runs, pagination and status filtering. [Board claims](../server/tests/board_claims.rs) covers ties and racing pickup. |
| #4, #5, #16 · delegation, peer Work, evidence, corrections and owner approval | [Handoffs](../web/e2e/live/board-handoff.spec.ts), [owner review](../web/e2e/live/work-reviews.spec.ts) and [review decisions](../server/tests/work_reviews.rs) exercise linked tickets and exact submitted revisions. |
| #17, #18 · brief, escalation, two waits, privacy, approval, delivery and resumption | [Clarifications](../web/e2e/live/manager-clarifications.spec.ts) and [Questions](../web/e2e/live/approved-questions.spec.ts) exercise the shared manager slot and rerouting under [ADR 0011](adr/0011-ticket-workflow.md). |
| #62, #63 · explicit key choice, alias pricing and provider limits | [Named grants](../web/e2e/live/provider-keys.spec.ts), [model pricing](../web/e2e/live/model-pricing.spec.ts) and [Codex Responses](../web/e2e/live/openai-attempts.spec.ts) exercise saved choices and durable submission. |
| #20 · per-agent tools and Work handoffs | [Permissions](../web/e2e/live/agent-tool-permissions.spec.ts) and [attachments](../web/e2e/live/ticket-attachments.spec.ts) cover owner configuration, publication, delegation and download. |
| #67 · remote capacity and revocation | [Runner settings](../web/e2e/live/remote-runners.spec.ts) and [two-worker drill](../runners/claude/test/remote.test.ts) exercise assignment, loss and recovery. |

The sample workspace, actor switcher, simulated browser writes and local export belonged to the prototype. Owner access tests seed inert legacy records and verify isolation. Use independent clients for agent actions and [service logs](../server/README.md#diagnose-an-operation) for diagnostics. The [build guard](../scripts/unified-ui.test.mjs) checks the entry, dependencies and emitted modules.

The Hive #79–87 verification uses synthetic fixtures for [provider levels](../web/e2e/live/hive-80-provider.spec.ts), [start and readiness](../web/e2e/live/hive-81-84-starts.spec.ts), and [owner replies](../web/e2e/live/hive-85-87-owner.spec.ts) alongside [runtime](../server/tests/runtime_attempts.rs) and [clarification](../server/tests/manager_clarifications.rs) integration coverage.
