# Hive web UI

The browser-only React UI. Records stay in this browser's IndexedDB: your company in `hive-owner` and the Northstar Studio sample in `hive-sample`.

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
npm run test:e2e
```

`npm run test:e2e` serves the production build from `dist/`, so run `npm run build` first.

## Find your way around

- `src/routing.ts` parses and formats workspace-scoped board and ticket URLs.
- `src/theme.ts` persists the Light (`Framed Sheet`) and Dark (`Obsidian Control Room`) workspace theme preference.
- `src/workspace/` opens and upgrades workspace databases, runs ticket and setup transactions, seeds the sample, and records diagnostics.
- `src/features/organization/` holds the company and the setup form.
- `src/features/agents/` holds agent profiles.
- `src/features/tickets/` holds the five-column board, Jira-style compact right drawer, full-page ticket detail view, multi-thread root chat, ticket prefixes, and the actor switcher.
- `e2e/` holds the Playwright acceptance tests.

## Diagnostics

**Export diagnostics** downloads the current workspace's recent setup, reopen, ticket creation, claim, delegation, refresh, and message events as JSON. Hive keeps the latest 500 events per workspace and reports how many older ones were dropped. Events carry identifiers, actors, sequences, states, outcome codes, and company-derived board prefixes and ticket keys (such as `AR-1`), without company-name or agent-name fields or message text. A derived prefix can equal a short company name: `ABC` produces the prefix `ABC`. Each event is also written to the browser console, and a failure to save one is reported there.
