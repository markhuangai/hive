# Hive web UI

Rust serves the React app on the same origin as the API. Run the [packaged service](../server/README.md) or [install with Compose](../docs/self-hosting.md). The browser signs in as the owner. Use an independent authenticated client to act as an agent. Hive leaves old IndexedDB databases untouched.

Use **Account** for identity, credential management and sign-out. **Reconnect** appears with recovery notices and is otherwise available in **Account**. On narrow screens, **Menu** opens workspace navigation. IBM Plex Sans and Mono ship with the embedded build. Their licenses are in **Account**.

## Root chat

[Set up the hosted manager](../docs/self-hosting.md#talk-to-root) to use the live [conversation](src/live/RootSession.tsx). The production [browser test](e2e/live/hosted-root.spec.ts) uses a temporary company and a local provider. The separate review build below is for rehearsing the interface.

## Try Root chat and schedules locally

Run `npm run review` from this directory and add `?view=root` to the printed loopback URL. This [React preview](review/root/RootReview.tsx) uses sample teams and scripted replies. Use sample text only. Your changes stay in this tab when session storage is available. No model, worker or Hive server receives a request.

- Ask Root to **Check website traffic every Monday**. Send the example, select **Summary** or **Approval request**, check the dates in **Edit** and choose **Confirm schedule**. Root asks for missing details. The **Automatic scheduling** setting lets you opt into activating clear requests immediately.
- Try a follow-up in the same conversation. Send **Ask Finance to review overdue invoices**, then “Do that every Monday.” Reply “9 AM” when Root asks for a time. The preview carries the brief and delivery choice forward. A confirmed schedule creates a fresh team ticket on each run.
- Use **Try a run** to see a report. Choose **No significant change** to see how a quiet closure appears in **Run history**. This option depends on the example’s instructions. Active tasks also run on schedule while the preview tab stays open. The preview skips missed runs and overlapping tickets.
- Send **Ask Finance to review overdue invoices and send me the follow-up plan for approval.** Open **Ticket history** to follow the same ticket from Finance through Billing and back to Root. Choose **Request changes** to see a new revision.

The [scripted examples](review/root/work.ts) run only in the local preview. The live app uses the server’s [Root prompt and MCP tools](../server/README.md#hosted-root).

Run `npx playwright test e2e/root-review.spec.ts` for the [browser checks](e2e/root-review.spec.ts).

## Review company plans and rooms locally

With the web dependencies installed, run `npm run review` from this directory and open the printed loopback URL. The [review entry](review/main.tsx) builds separately from the owner portal. It uses fictional agents and scripted decisions. It stores the rehearsal in this tab's session storage and makes no Hive or model requests. Use sample text only.

- In **Company plan**, adjust responsibilities, specialist reporting lines, providers, models and runners. **Review access** shows existing grants and lets you confirm new ones separately. **Confirm local plan** updates the rehearsal. The eight example prompts keep their scripted behavior when role text changes.
- In **Rooms**, choose **D2 · Correct a forecast** and send it. Postman drafts the notice. A dedicated moderator selects Weather after the draft introduces a forecast. After Weather corrects the forecast, Postman acknowledges the earlier warning and posts a separate one-sentence revision. Each speaker receives the original reply chain, the last eight messages, up to four of their own earlier contributions, the moderator’s purpose and shared guidelines. An excerpt per author summarizes older room messages. These are rehearsal defaults. The script demonstrates the guidelines without invoking a model. Check **Turn history** for decisions. A follow-up appears immediately and the current speaker finishes before the moderator considers the new messages. **Stop** cancels the pending turn.
- In **New room**, search for a name, team or responsibility, choose a result and click **Add**. Remove invitees using their pills. The moderator sits outside the directory. Participants use their assigned runners. No room controls change placement or capacity.
- The optional owner-shell build uses `npm run build -- --mode rooms`. It adds **Rooms** at `/?view=rooms` alongside the normal board with an isolated five-slot example. It must only be used with an isolated test company. Switching rooms pauses the scripted exchange. The ordinary release excludes the review.

Run `npx playwright test e2e/room-review.spec.ts` for the [review checks](e2e/room-review.spec.ts). They build a temporary copy and use a separate browser context per case. Rooms remain a separate rehearsal.

## Check it

Run from this directory with Node 24, npm and Rust 1.100.1. The integration suite uses the private host relay and a controlled HTTPS endpoint with synthetic credentials.

```sh
npm ci
npm ci --prefix ../runners/claude
# Live automation cases need Docker with Landlock and the verified CLI.
export HIVE_TEST_CLAUDE="$HOME/hive-claude-2.1.347/claude"
npx playwright install --with-deps chromium
npm run typecheck
npm run lint
npm run format:check
npm run build
node --test ../scripts/unified-ui.test.mjs
cargo build --release --locked --manifest-path ../server/Cargo.toml
node --test ../scripts/run-web-tests.test.mjs
npm run test:unit
npm run test:integration
npm run test:coverage
npm run test:e2e
```

Rebuild the web app and executable after UI changes. Vite writes the release to `dist/` and its module inventory to `.vite/`. Only the release is embedded. Vitest runs React in Chromium against temporary Hive storage. Playwright exercises the release binary with file-backed SQLite and real MCP clients. See the [journey map](../docs/live-parity.md).

## Find your way around

- [Owner workspace](src/live/Workspace.tsx) connects the board, teams, agents, settings and reviews.
- [Teams](src/features/organization/OrganizationView.tsx) reads a consistent queue snapshot. Use **Refresh status** after changes from an independent client.
- [Agent settings](src/features/agents/ProviderForm.tsx) keep the selected key reference, model, effort and limits per named agent.
- [Ticket detail](src/features/tickets/TicketDetail.tsx) shows linked work, waiting requests, reviews, history and automated attempts.
- [Service diagnostics](../server/README.md#diagnose-an-operation) explain how to follow a request. Keep browser traces, screenshots, credentials and ticket content out of shared artifacts.
