# Hive web UI

The live UI uses the [Hive service](../server/README.md). In the standalone prototype, records stay in this browser's IndexedDB: your company in `hive-owner` and the Northstar Studio sample in `hive-sample`.

## Run it

Use Node 24 and npm.

```sh
npm ci
npm run dev
```

## Check it

```sh
npm run typecheck
npm run lint
npm run format:check
npm run test:unit
npm run build
npx playwright install --with-deps chromium
npm run build:live
cargo build --release --locked --manifest-path ../server/Cargo.toml
npm run test:e2e
```

`npm run test:e2e` serves the prototype production build from `dist/` and starts the live release executable, so build both first. Use `npm run test:e2e -- --project chromium` for prototype-only checks.

## Live owner access and coverage

Build the live UI with `npm run build:live`. Rust embeds `dist-live/`, separately from the prototype's `dist/`. Follow [service setup](../server/README.md) to enroll, sign in and configure MCP access. Use Teams to add a team and its manager or a specialist. Use Agents to edit reporting lines, responsibilities, private instructions and specialist Scale. On the root board, choose **Talk to** your manager. Send a request to create a ticket or select an existing thread to add context. Open a card for a preview or use **Full page** to bookmark it. **Refresh tickets** and **Reconnect** fetch changes without idle polling. Open a team board to follow delegated work. Each profile shows Now, Next, Waiting and capacity. In **Reviews**, open a root submission, start review, then approve or return it with guidance. If the response is lost, reopen the ticket in the same tab and choose **Retry unconfirmed review**. The live browser always acts as the owner. Use separate agent credentials for the [live workflow](../docs/adr/0011-ticket-workflow.md).

If delivery is uncertain, keep the tab open and choose **Retry send**. The tab retains only the unresolved submission for this owner and company in session storage. If storage fails, recovery lasts only in memory. Reconnect alone cannot confirm delivery. Sign-out clears pending ticket data. Check the board before resending after losing a tab. See [root conversation recovery](../docs/adr/0010-root-conversations.md).

See [company and access recovery](../docs/adr/0009-company-directory.md). The live UI does not open either prototype database.

`npm run test:unit` runs the existing Node logic tests. `npm run test:integration` runs React with real IndexedDB in headless Chromium. `npm run test:coverage` runs both projects together and includes every production TypeScript and TSX file. The frontend executable-line floor is 90%. The [root coverage check](../scripts/check-coverage.mjs) also requires complete source inventories and an independent 90% backend result.

After building the live UI and `server/target/release/hive`, run `npm run test:e2e -- --project live` for focused owner-access acceptance. The full E2E command also preserves the prototype journeys. Live tests start the release service in fresh temporary data directories. They disable browser captures to protect enrollment and credential values and validate the bounded JSON service logs. Root `python3 scripts/check-release.py` verifies the executable alone with real browser and MCP clients and proves missing-asset rejection and UI-only incremental rebuilds.

## Find your way around

- `src/routing.ts` parses and formats workspace-scoped board and ticket URLs.
- `src/theme.ts` persists the Light (`Framed Sheet`) and Dark (`Obsidian Control Room`) workspace theme preference.
- `src/workspace/` opens and upgrades workspace databases, runs ticket and setup transactions, seeds the sample, and records diagnostics.
- `src/features/organization/` holds the company and the setup form.
- `src/features/agents/` holds agent profiles.
- `src/features/tickets/` holds the five-column board, Jira-style compact right drawer, full-page ticket detail view, multi-thread root chat, ticket prefixes, and the actor switcher.
- `e2e/` holds the Playwright acceptance tests.

## Diagnostics

A manager holding a Work ticket can use **Child deliverable** in its Overview to request a separate result from a sibling team’s manager. **Parent** and **Child tickets** links retain the relationship after delegation. The issued key stays with the ticket if its current board changes. See the [routing decision](../docs/adr/0005-manager-routed-assistance.md) for the agreed refinement workflow and its implementation stages.

Creation events include the parent, child, receiving board and first manager IDs. Delegation records the current board and assignee separately. A repeated creation operation returns the same child. Refresh events pair the selected board with its own prefix and retain the root issuer prefix for owner-thread lookup. If an unrelated owner thread is invalid, the valid team board remains available with a visible Root chat error. Previously validated conversations remain marked stale until a successful read.

**Export diagnostics** downloads the current workspace's recent setup, reopen, ticket creation, claim, delegation, refresh, and message events as JSON. Hive keeps the latest 500 events per workspace and reports how many older ones were dropped. Events carry identifiers, actors, sequences, states, outcome codes, and company-derived board prefixes and ticket keys (such as `AR-1`), without company-name or agent-name fields or message text. A derived prefix can equal a short company name: `ABC` produces the prefix `ABC`. Each event is also written to the browser console, and a failure to save one is reported there.

## Ordered pickup and Scale

Choose a named SME in **Acting as** to claim its oldest assigned ready ticket. Managers retain one slot. Agent detail shows **Now**, **Next**, requested Scale and active capacity. Lowering an occupied Scale preserves active work and shows **draining** until occupancy reaches the target. Claims resume only below that target. New Northstar Studio samples start Ben at Scale 2 and Bea at Scale 1. Existing sample edits stay intact.

[Pickup decision](../docs/adr/0006-replica-pickup.md)

## Work reviews, routed Questions, and clarifications

- **Submit & review Work:** An active assignee submits a written result plus at least one supporting evidence item (labeled HTTP(S) link without credentials and/or plain-text/Markdown note). The ticket enters **In Review** (`Queued`) in the direct manager's arrival-ordered **Reviews** inbox (or Owner's inbox for root work). Managers share one active slot across assignments and reviews. **Approve** marks the ticket **Done**; **Request changes** requires alignment guidance and returns the ticket to **To Do** at its original ready timestamp. Reporting-line edits reroute open reviews atomically and keep paused reviews paused.
- **Manager-routed Questions:** From active Work or an active review, search the colleague directory (each scaled SME appears once) to request a blocking or nonblocking Question. Under [ADR 0005](../docs/adr/0005-manager-routed-assistance.md) and [ADR 0007](../docs/adr/0007-ticket-handoffs.md), SMEs record requests for their own manager to dispatch to sibling teams; managers dispatch directly to siblings or their own manager. Unapproved answer drafts and private feedback stay isolated to the respondent and current direct reviewer until approval delivers the answer once and clears only its named blocker.
- **Clarifications & stalled-handoff diagnosis:** Use **Clarify assignment** to route brief questions to the delegator/requester or escalate authority conflicts one manager at a time (`SME → manager → root manager → Talk to ‹root manager›`). Each blocking Question or clarification is tracked independently (`2 → 1 → 0`) while keeping the ticket's key and assignee intact across boards, Agent Detail (**Now / Next / Waiting**), **Reviews**, and Root chat.

## Diagnose handoffs and claims

At normal INFO level, **Export diagnostics** records `ticket.claim`, `ticket.submit`, `ticket.review`, `ticket.question`, `ticket.clarification`, `ticket.list`, and `organization.edit` with start and terminal outcomes, IDs, revision numbers, evidence kind counts, queue positions, blocker counts before/after, and delivery IDs. WARN records validation failures, stale revisions, wrong reviewers/respondents, unauthorized skips, and idempotent replays. ERROR records storage failures and transaction aborts. Names, prose, drafts, evidence contents, and URLs are excluded.

Save the download and filter its events, preserving workspace, schema, retention counters, and operation IDs:

```sh
jq '{workspaceKind,schemaVersion,capacity,droppedCount,firstRetainedSequence,events:[.events[] | select(.event | test("^(ticket[.]|organization[.]edit$)"))]}' "$export"
```

For a race or stale review, match the ticket and compare operation IDs, `attemptedRevisionNumber` vs `currentRevisionNumber`, or `observedExecutionAttemptId` vs `executionAttemptId`. Follow each operation from `started` through `evaluated` to its terminal outcome. Decision arrays are split into numbered parts of up to 25 entries (`decisionPart` through `decisionParts - 1`). A start without a terminal result indicates a possible stall only when capture is complete (`droppedCount` and `firstRetainedSequence`). Console output is the fallback if diagnostic storage fails.

A full capacity rejection requires active work or review to finish or an owner Scale increase. An order rejection names the next eligible ticket. A lost race requires a refresh. A failed transaction requires fixing the reported cause before retry. An invalid upgrade leaves the original database in place for a forward correction.
