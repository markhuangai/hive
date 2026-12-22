---
status: accepted
---

# Develop features test-first and require CI before merge

[ADR 0012](0012-live-runtime.md) supersedes the prototype, IndexedDB and dual-build requirements below. Both independent coverage floors remain in force. [ADR 0017](0017-parallel-ci-and-build-once-images.md) splits `Hive CI` into parallel jobs with one build-once image producer and trusted `main` release reuse.

Hive has no separate QA team. The person implementing a feature or fixing a bug owns the tests that demonstrate its behavior. Start with observable acceptance cases, including the failure and recovery paths relevant to the change. Write a test, run it to see the intended assertion fail, implement the smallest passing change, then refactor with the suite green.

For example, a stale approval must leave the requester waiting. Retrying a valid approval must deliver exactly one answer. Exercise the actual ticket operation and verify the resulting state. Use a browser test when the behavior spans the board, the review inbox, or a page reload.

## Checks before merge

GitHub Actions runs the `Hive CI` job on a GitHub-hosted Linux runner for pull requests, merge groups, and pushes to `main`. Require the `Hive CI` status from GitHub Actions on `main`. Each PR identifies the acceptance cases it covers and the observed failing and passing results. The reviewer checks those cases against the requested behavior.

| Project phase | Checks |
| --- | --- |
| Documentation | Check patch whitespace and local Markdown links and anchors. Local links can be checked from the repo root with `lychee --offline --include-fragments=anchor-only --no-progress './**/*.md'`. |
| React UI | Install dependencies from the lockfile. Type-check, lint, check formatting, and run feature tests. Build the production UI, then run Playwright against that build. |
| Rust backend | Check formatting and Clippy, run unit and integration tests against the real behavior, then build the release binary. |

The first implementation PR for each component must replace that component’s guard in the workflow with its real checks. Keep the other component’s guard until its own implementation begins. This prevents a documentation-only result from approving product code. [Workflow](../../.github/workflows/ci.yml)

## Full-stack release checks

With the first Rust API, require unit, integration and end-to-end tests for both components. Vitest V8 includes every production TypeScript and TSX file, including the prototype and live UI. Browser integration runs React with native IndexedDB in Chromium. Rust uses cargo-llvm-cov with the pinned toolchain, including the service entry point and build script. Each component must reach at least 90% executable-line coverage independently. Missing, empty, stale or incomplete reports fail the gate. Test-only and generated files are excluded. Untested production files remain in the denominator.

Build the prototype and live UI separately before compiling the service. Run Playwright against both production builds. Live scenarios use the embedded UI from the release executable. A packaging check runs that executable alone, exercises browser sign-in and a real MCP client, rejects missing assets and proves UI-only incremental rebuilds. Keep credentials out of browser captures and upload only checked coverage summaries and safe service logs for seven days. See [owner access](0008-owner-access-and-release-checks.md) and [service checks](../../server/README.md).
