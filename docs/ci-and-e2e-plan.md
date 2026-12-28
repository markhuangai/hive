# Hive CI and end-to-end testing plan

**Status** — Awaiting implementation approval. Saving this plan does not authorize implementation or publication.

**Target** — Complete the full Pull request checks workflow in under 30 minutes, build each Hive Docker image once per CI run, and release the exact images tested on `main`.

## 1. Parallelize CI

At the planning baseline of `49ed988`, the last three successful `main` runs took between 52 and 54 minutes. The [latest run](https://github.com/markhuangai/hive/actions/runs/50888839745) took 53 minutes and 30 seconds.

Replace the sequential `Hive CI` job in the [CI workflow](../.github/workflows/ci.yml) with four parallel testing jobs, one image producer and a lightweight final check. Start the web job immediately. Jobs that need the Hive images can run in parallel once the producer finishes.

```mermaid
flowchart TD
    A[PR, main push or merge group] --> B[Matched images]
    A --> C[Web and E2E]
    B --> D[Rust tests]
    B --> E[Coverage]
    B --> F[Infrastructure tests]
    B & C & D & E & F --> G[Hive CI]
    G --> H{Eligible main push?}
    H -->|Yes| I[Verify CodeQL and tested images]
    I --> J[Publish release candidate]
    J --> K[Manual stable promotion]
```

| Job | Responsibilities | Target duration |
| --- | --- | --- |
| Matched images | Build, validate and export all three images | 8–10 min |
| Rust tests | Formatting, Clippy, unit, integration and native CLI tests | 12–16 min |
| Coverage | Frontend and Rust coverage, report validation | 12–16 min |
| Web and E2E | Type checking, lint, formatting, unit, integration, Playwright and packaging | 15–20 min |
| Infrastructure tests | Runner, Landlock, Compose, recovery and two-host tests | 10–15 min |
| Hive CI | Verify every preceding job succeeded | Under 1 min |

**Estimated total** — 20–27 minutes, including the image dependency. Confirm this estimate on GitHub-hosted runners. Measure from workflow creation to successful completion on the PR revision, including queue time and artifact transfers.

Preserve all existing checks, workflow triggers, the required `Hive CI` status and the independent [90% line coverage floors](adr/0012-live-runtime.md) for the frontend and Rust. Keep the [coverage report and source inventory checks](../scripts/check-coverage.mjs).

## 2. Build once, test everywhere and release the same images

Hive produces three images from the [Dockerfile](../Dockerfile) for the server, Codex runner and Claude runner.

### Current

```mermaid
flowchart LR
    A[Source] --> B[CI image builds]
    A --> C[Compose rebuilds]
    A --> D[Remote worker rebuilds]
    A --> E[Release candidate rebuilds]
```

### Proposed

```mermaid
flowchart LR
    A[Source revision] --> B[One image build job]
    B --> C[Verified OCI archives]
    C --> D[CI consumers]
    C --> E[Trusted main release candidate]
    E --> F[Stable promotion by digest]
```

- Build each variant once per CI run, sharing common Docker build stages.
- Export OCI archives with checksums, source revision and image digests. Distribute immutable artifacts to dependent runners.
- Load and verify images before testing. Disable implicit Compose rebuilds and replacement pulls for Hive images in CI.
- Update remote worker fixtures to use the shared image revision. Preserve checks that reject mismatched workers.
- Remove image rebuilding from the release candidate workflow. Select the verified artifacts from the successful `main` push CI run for the exact commit, even when CodeQL finishes last.
- Keep PR images test-only. Preserve manual stable promotion by digest and seven-day artifact retention.

Keep the separate Rust coverage compilation and the [intentional executable rebuild tests](../scripts/check-release.py).

**Affected areas** — [Image builder](../.github/scripts/images.sh), [Compose tests](../tests/self-host/compose-smoke.sh), [remote worker tests](../runners/claude/test/remote.test.ts), [release candidate workflow](../.github/workflows/release-rc.yml), [release validation](../.github/scripts/release.mjs) and [registry verification](../.github/scripts/registry.mjs).

## 3. Cover every shipping website function

At the planning baseline, the [Playwright suite](../web/e2e/) contains 125 tests across 22 files, including nine preview tests. Reuse existing coverage and add missing journeys.

| Feature | Normal user scenarios |
| --- | --- |
| Authentication | Enrollment, sign-in, sign-out, session recovery and password changes |
| Company | Create a company, configure Root and reopen after restart |
| Teams | Create nested teams, assign managers and inspect reporting lines |
| Agents | Create specialists, edit profiles, change Scale and reporting lines |
| Credentials | Create, use, revoke and replace credentials |
| Board | Filter, navigate, inspect queues and open tickets |
| Conversations | Create requests, reply, resume and reopen conversations |
| Work tickets | Delegate, create child tickets, track dependencies and complete work |
| Questions | Cross-team requests, private drafts, approval and delivery |
| Reviews | Start review, request changes, resubmit and approve |
| Attachments | Publish, transfer, inspect and download files |
| Automation | Automatic and Manual modes, start, retry, cancel and resolve |
| Providers | Connections, keys, models, token counts and limits |
| Runners | Enrollment, capacity, authorization and revocation |
| History | Ticket history, run history and diagnostics |
| Navigation | Mobile, keyboard, themes, reload and persistent state |
| Recovery | Restore a company, reconcile access and resume execution |
| Company planning and Rooms | Keep [preview journeys](../web/README.md#review-company-plans-and-rooms-locally) separate until backend support ships |

Maintain the coverage inventory in the [live UI journey map](live-parity.md). Map every shipping function to a successful Playwright journey through the production UI and assert the resulting state.

## 4. Complete MCP end-to-end coverage

Exercise the 42 [relay owner tools](../server/tests/owner_access.rs) and all 50 [portable owner tools](../server/tests/owner_setup.rs) through authorized identities, plus the supported execution-scoped tools. Check the [MCP implementation](../server/src/mcp.rs) and [worker attachment operations](../runners/claude/src/local-tool.ts) when mapping cases.

| Area | MCP tools |
| --- | --- |
| Identity | `identity`, `directory` |
| Organization | `company_setup`, `organization_read`, `organization_edit` |
| Credentials | `agent_credential_read`, `agent_credential_revoke` |
| Providers | `provider_settings`, `provider_configure` |
| Registry | `mcp_catalog`, `mcp_test`, `mcp_update` |
| Agent setup | `agent_environment_read`, `agent_environment_edit`, `agent_effective_access` |
| Provider management | `provider_discover`, `provider_manage` |
| Monitoring and recovery | `runner_inventory`, `runner_revoke`, `runtime_history`, `runtime_control`, `operation_status`, `operation_settle` |
| Permissions | `tool_policy_read`, `tool_policy_write` |
| Automation | `agent_start_mode_read`, `agent_start_mode_write`, `ticket_start` |
| Discovery | `ticket_list`, `ticket_read`, `ticket_board`, `ticket_work` |
| Ticket operations | `ticket_create`, `ticket_claim`, `ticket_message_append`, `ticket_progress` |
| Delegation | `ticket_delegate`, `ticket_child`, `ticket_children` |
| Questions | `ticket_question`, `ticket_dispatch` |
| Clarifications | `ticket_clarify`, `ticket_clarification_claim`, `ticket_direction`, `ticket_clarification_answer` |
| Reviews | `ticket_submit`, `ticket_review_start`, `ticket_review_decide` |
| Attachments | `attachment_list`, `attachment_read` |
| Execution-scoped attachments | `attachment_publish`, `attachment_copy` |

Use real MCP clients against isolated Hive services. Verify successful operations, authorization boundaries, stale revisions, replay safety and persistence. Add a coverage check that detects newly exposed MCP tools without mapped behavioral tests.

## 5. Verify UI and MCP handoffs

| Scenario | Expected outcome |
| --- | --- |
| MCP creates an organization | Teams and Agents display the correct hierarchy after reload |
| Owner creates teams through the UI | MCP reads identical assignments and reporting lines |
| Owner commissions work | MCP agents claim, delegate and submit results visible in the UI |
| Owner requests changes | Agent receives feedback, resubmits and obtains approval |
| Cross-team Question | Only the approved answer reaches the requester, exactly once |
| Manual scheduling | MCP selects the second waiting ticket and only that occurrence becomes eligible |
| File handoff | Agent publishes a file and the owner downloads matching bytes |
| Credential revocation | An existing MCP session loses access immediately |

Include a newsroom-style organizational journey using controlled providers and synthetic content. Keep paid provider calls outside normal CI.

## 6. Risk

| Failure | Mitigation |
| --- | --- |
| A skipped parallel job produces a green CI result | Require explicit success from every dependency |
| A release publishes an untested image | Validate repository, workflow, trusted main push, revision, artifact identity and digests |
| A missing artifact silently triggers rebuilding | Fail the consumer and report the missing artifact |
| Parallel tests interfere with one another | Isolate storage, ports, credentials, Compose projects and worker identities |
| Coverage reports become incomplete after splitting jobs | Preserve both coverage floors and source inventory validation |
| Test fixtures conceal broken UI functionality | Perform each action under test through its real interface |

Preserve the readiness assertions associated with [issue #109](https://github.com/markhuangai/hive/issues/109). Investigate any recurrence without masking failures through retries.

## 7. Definition of done

- [ ] The full Pull request checks workflow completes successfully in under 30 minutes, including queue and artifact transfer time.
- [ ] Each Hive Docker image builds exactly once per CI run.
- [ ] Release candidates reuse the verified `main` image digests.
- [ ] Every shipping website function has a normal Playwright journey.
- [ ] Every supported MCP tool has behavioral coverage.
- [ ] UI and MCP interoperability journeys pass.
- [ ] Frontend and Rust independently maintain at least 90% line coverage.
- [ ] Existing packaging, security, recovery and deployment tests pass.
- [ ] Independent plan audit and implementation verification pass.
- [ ] Documentation and CI architecture decisions are updated.

Verify release reuse first with the [isolated registry drill](../tests/self-host/release-smoke.sh). Actual publication remains subject to the existing trusted `main` release process.

**Scope** — CI, tests, supporting fixtures, release artifact reuse and documentation. Product feature development, merging, deployment, repository settings changes and paid AI rehearsals are excluded.
