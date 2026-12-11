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

- `src/workspace/` opens a workspace database, sets up the company and records diagnostics.
- `src/features/organization/` holds the company and the setup form.
- `src/features/agents/` holds agent profiles.
- `src/features/tickets/` holds boards and ticket prefixes.
- `e2e/` holds the Playwright acceptance tests.

## Diagnostics

**Export diagnostics** downloads the current workspace's recent setup and reopen events as JSON. Hive keeps the latest 500 events per workspace and reports how many older ones were dropped. Events carry IDs and outcome codes, never the names you typed. Each event is also written to the browser console, and a failure to save one is reported there.
