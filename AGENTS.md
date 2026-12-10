# Working on Hive

Hive is in the research and documentation phase. Start implementation only on the owner’s explicit instruction. The first implementation phase is the React UI. Begin the Rust backend after the owner approves the running UI. [UI-first decision](docs/adr/0001-ui-before-backend.md)

## Working agreement

- Inspect the worktree and read the relevant files before proposing edits. State what you will change and why. Verify unknowns and ask the owner when alternatives materially change scope, risk, or design.
- Make the smallest change that meets the request. For a nontrivial proposal, show the affected area and explain what, why, where, risk, and how. Give two concrete failure modes and mitigations for high-impact changes.
- Get explicit permission in a direct user message before destructive or irreversible actions. This includes rewriting or deleting working code, committing, pushing, deploying, destructive resets, and disabling hooks. Stop immediately if the owner asks.
- Keep secrets out of staged changes, commits, and output. Redact credential values before sharing logs. Use the team-shared space for Hive project memory.
- Exercise each meaningful change through its normal entry point. Investigate failures before retrying. Report what you checked, the result, and anything still unverified.

## Product rules

Use *ticket* for the record of work or a conversation. A board card displays that ticket. The requester and the agent doing the work can belong to different teams. Read the relevant decision before changing scheduling or review behavior.

- [Agent discovery, queues, and waiting tickets](docs/adr/0002-conversation-tickets.md)
- [Who approves a ticket and when an answer is delivered](docs/adr/0003-direct-manager-approval.md)

## Implementation defaults

Strong typing is a project requirement. The following defaults guide implementation once the owner authorizes it.

- Group the React UI under `web/src/features/`. Keep teams and reporting lines in `organization/`, profiles and the colleague directory in `agents/`, and boards, queues, conversations, and reviews in `tickets/`. The planned Rust application belongs in `server/`.
- Enable TypeScript `strict`, `noUncheckedIndexedAccess`, and `exactOptionalPropertyTypes`. Use distinct ticket and agent ID types. Model ticket states with discriminated unions in TypeScript and enums in Rust. Validate stored data and incoming requests before using them as domain values. Return typed errors for recoverable failures.
- Keep each ticket rule in one operation shared by its callers. For a question ticket, verify the direct manager and the submitted revision, then publish the approved answer and clear the associated wait together. A retry must deliver the answer only once.
- Apply KISS and YAGNI. Pass dependencies explicitly and construct the initial browser store at startup. Introduce a repository when it encapsulates concrete storage queries or transactions, and a factory when a real configuration choice requires one.
- Reuse existing code and maintained dependencies. Before implementing a standard format or protocol, check the package registry, verify compatibility, and follow the project’s package-manager and lockfile conventions.

## Verification and documentation

Use test-driven development for features and behavior-changing fixes. Write an acceptance case against a real entry point, observe it fail for the expected reason, make it pass, then refactor and rerun the suite. For a bug fix, the first test reproduces the defect. In the PR, identify the cases covered and report the failing and passing checks. The current PR revision must pass `Hive CI` before merge. [Testing expectations and CI](docs/adr/0004-test-driven-development-and-ci.md)

Use the TypeScript compiler to check the UI, ESLint for linting, and Prettier for formatting. Test real ticket transitions and browser persistence. Build the production UI and exercise the cross-team question and approval flow against it in Playwright. In the Rust phase, run `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test`, and a release build.

Write the root README for someone considering using Hive. Give directories short READMEs where local setup or navigation helps. Record the rationale for durable decisions in an ADR and link to it from related guidance. For documentation changes, follow the links from the root README and check the patch for whitespace errors. [Documentation index](docs/README.md)
