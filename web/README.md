# Hive web UI

Rust serves the React app on the same origin as the API. Run the [packaged service](../server/README.md) or [install with Compose](../docs/self-hosting.md). The browser signs in as the owner. Use an independent authenticated client to act as an agent. Hive leaves old IndexedDB databases untouched.

Use **Account** for identity, credential management and sign-out. **Reconnect** appears with recovery notices and is otherwise available in **Account**. On narrow screens, **Menu** opens workspace navigation. IBM Plex Sans and Mono ship with the embedded build. Their licenses are in **Account**.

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
