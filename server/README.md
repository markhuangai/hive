# Hive service

Use `hive check-config --config PATH` to validate portable settings without opening SQLite. Start with `hive serve --config PATH`. See [private hosting](../docs/self-hosting.md#private-server-and-claude-worker).

Use Rust 1.100.1 and Node 24. Build the browser assets before compiling the service.

```sh
npm ci --prefix ../web
npm run build --prefix ../web
cargo build --release --locked
./target/release/hive serve --data-dir ./hive-data
```

The service defaults to `0.0.0.0:4183`, including after an upgrade. For host-only access pass `--listen 127.0.0.1:4183`. It serves the embedded UI, browser API and `/mcp` from the same listener. The executable needs no Node, build tree or external frontend files at runtime.

## Claim the instance

Run this command on the host with access to the data directory. Keep its output private.

```sh
./target/release/hive enroll-code --data-dir ./hive-data
```

Open the UI, enter that code and a password of 12 to 256 bytes, then sign in. A code expires after ten minutes and can establish only one owner. The database retains the owner across restarts. Enter the company and root manager names to create the first board. Existing prototype data is never imported automatically.

For personal Codex on a portal-key installation, [sign in through the browser](../docs/self-hosting.md#authorize-personal-codex). To make an external service available to managed agents, [configure its connection in Settings](../docs/self-hosting.md#connect-an-external-mcp-server).

Create an MCP credential in the UI and store the secret securely. Configure your MCP client for Streamable HTTP at `http://127.0.0.1:4183/mcp` with that bearer token. Use `identity` to check the caller and company. An owner can instead call `company_setup` with `companyName`, `rootManagerName` and a fresh UUID as `operationId`. Reuse that UUID and the same inputs on retry. Read the current revision with `organization_read` before calling `organization_edit`. Refresh after a stale revision. Issue credentials from the agent profile. Use `agent_credential_read` and `agent_credential_revoke` to inspect and withdraw access. See [owner MCP setup and upgrade permissions](../docs/self-hosting.md#configure-the-company-through-owner-mcp). Agents can call `identity` and `directory`. Revoking a credential denies the next request, including inside an existing MCP session. The browser session uses a separate cookie.

## Hosted Root

With `--config`, [Root](src/root.rs) uses the configured Messages or Responses endpoint. The [prompt](src/root/prompt.txt) and [private MCP tools](src/root/tools.rs) let the model retrieve earlier conversation context, inspect teams and tickets, assign work, manage schedules, answer clarifications and review submissions. The server gives each invocation only the tools for its event. These tools run over an in-memory transport and are separate from the public bearer API. No worker or shell runs for chat.

The signed-in owner reads `GET /api/root`. Send `message`, `preference`, `schedule` or `retry` to `POST /api/root` with the snapshot’s `installationId` and the same UUID in the `x-operation-id` header and JSON `operationId`. To recover a lost response, resend the original request with both IDs unchanged. To retry a failed turn, send a new `retry` operation with the error’s `turn` and `failureId`. Schedule changes require the displayed version. `POST /api/root/preview` checks proposed calendar dates without saving. See [ADR 0021](../docs/adr/0021-hosted-root.md) for recovery, review routing and the limits on relay-only installations.

## Work with tickets

Use the owner session or one bearer credential on the ticket API. Browser writes require an `Origin` matching the request scheme, hostname and port. Cookie-free bearer clients may omit it. Any supplied Origin must match. Send a matching UUID in the HTTP `x-operation-id` header and JSON `operationId` on every write. MCP writes take the UUID in their arguments. Supply `ticketKey` to MCP where the HTTP path uses `{key}`. The service determines authorship.

| HTTP | MCP | Caller and input |
| --- | --- | --- |
| GET /api/tickets | `ticket_list` | Owner or root, in issue order |
| GET /api/tickets/{key} | `ticket_read` | Authorized participant, with messages, links and activity. Use MCP `ticket_read` with `historyPage` for older history. |
| POST /api/tickets/{key}/progress | `ticket_progress` | Current Work handler records progress and next steps for the active claim |
| GET /api/tickets/{key}/attachments | `attachment_list` | Owner or current claimed Work assignee or reviewer |
| GET /api/tickets/{key}/attachments/{id} | `attachment_read` | Download bytes or read a bounded range with MCP on the same Work ticket |
| POST /api/tickets | `ticket_create` | Owner sends `body` to open a thread |
| POST /api/tickets/claim | `ticket_claim` | Claim only when the first ready action is an assignment. Check `ticket_work` for older reviews, clarifications or dispatches. Optional `ticketKey` must match |
| POST /api/tickets/{key}/messages | `ticket_message_append` | Owner or active root sends `body` on an open root thread |
| GET /api/tickets/board/{boardId} | `ticket_board` | Visible tickets on the current board |
| GET /api/tickets/work/{agentId} | `ticket_work` | Your ordered actions, or any agent as owner. Use `owner` for root reviews |
| POST /api/tickets/{key}/delegate or /child | `ticket_delegate`, `ticket_child` | Keep the key or open separate Work |
| POST /api/tickets/{key}/children | `ticket_children` | Create a required group of Work tickets and release the parent claim |
| POST /api/tickets/{key}/clarify | `ticket_clarify` | Request a brief clarification or escalation |
| POST /api/tickets/{key}/clarification_claim or /direction | `ticket_clarification_claim`, `ticket_direction` | Claim and resolve or forward one clarification |
| POST /api/tickets/{key}/question or /dispatch | `ticket_question`, `ticket_dispatch` | Request advice or dispatch a specialist’s request |
| POST /api/tickets/{key}/submit | `ticket_submit` | Submit a result and evidence |
| GET or POST /api/agents/{id}/start-mode | `agent_start_mode_read`, `agent_start_mode_write` | Owner reads or changes Automatic / Manual without touching the binding |
| POST /api/tickets/{key}/start | `ticket_start` | Owner selects an exact ready Manual occurrence; it does not allocate an attempt or authorize execution |
| POST /api/tickets/{key}/clarification_answer | `ticket_clarification_answer` | Owner answers one named direct brief question on the original ticket |
| POST /api/tickets/{key}/review_start or /review_decide | `ticket_review_start`, `ticket_review_decide` | Claim a revision, then approve or request changes |

For example, to open a ticket with an owner bearer credential on the default local listener, send the following request with a fresh UUID and replace the placeholder locally.

```http
POST /api/tickets HTTP/1.1
Host: 127.0.0.1:4183
Origin: http://127.0.0.1:4183
Authorization: Bearer <owner-credential>
Content-Type: application/json
x-operation-id: 7b61a4a9-5300-46b3-b352-c6011effe882

{"operationId":"7b61a4a9-5300-46b3-b352-c6011effe882","body":"Forecast revenue."}
```

Send nonblank text of at most 8192 bytes after trimming, subject to the HTTP request limit. Retry an uncertain write with the same identity, operation UUID and complete original payload, including target, expected versions and attempt IDs. A replay returns the original linked IDs with current detail. A changed operation conflicts. Use a new UUID for a deliberate new send. The root has one active slot. Replies keep it occupied. In Manual mode, every new retained turn needs a fresh Start for the same claim and latest owner follow-up. An externally serviced turn can retain the claim without creating a native attempt. A blocking request or submission releases the slot. A valid portable binding save enables scheduling by default. **Turn off automation**, ticket restrictions, recovery pause, and the exact enrolled runtime authorization remain independent gates.

Use MCP tools/list for the argument schemas. As an agent, use `directory` or `GET /api/directory` to compare direct reports’ responsibilities. Native assignments receive colleagues in the launch prompt. Before `ticket_delegate`, `ticket_child` or `ticket_children`, call `ticket_read`. Set `expectedRevision` to the top-level `orgRevision`, even when the ticket has no submissions. Copy `ticket.activityCount` and `ticket.messageCount` to `expectedActivityCount` and `expectedMessageCount`. Check that `ticket.state.executionAttemptId` still matches your claim before passing it as `expectedAttemptId`. Supply `recipientId`, `title` and `outcome` for each brief. For `ticket_delegate`, include a nonblank `context` explaining why you chose the recipient. Creating a child does not require this field.

Read `ticket_work` before claiming a review or clarification. For a native clarification, use the assigned `actionId` as `clarificationId` and `claimId` as `expectedAttemptId` in `ticket_direction`. Resolve with a written decision unless the assignment supplies `linkedOwnerReply`. In that case use its trusted arguments to import the latest saved owner reply. Reviews require the exact revision ID and number.

Follow [the live workflow](../docs/adr/0011-ticket-workflow.md) for dispatch and visibility. For delayed decisions, compare `respondentId` or `reviewerId` with the caller, then check `activeCount` against `targetCapacity`. Follow `originTicketId`, `blockerId`, `beforeCount`, `afterCount` and `deliveryId` to verify which wait cleared.

Back up both the stopped data directory and any separate private provider configuration before upgrading. Schema 11 replaces the installation and per-agent workflow toggles with explicit enrolled-runtime authorization. RC.4 did not record consent to the exact enrolled credential and harness, even when a prior launch was logged. Schema 11 therefore does not create native authorizations from those records. Disabled bindings, explicit legacy denials and recovery pause remain stopped. Enabled work does not need a provider resave. After the owner explicitly authorizes its current runner scope, runnable Automatic work can start and may incur provider charges without another click. Inspect authorization and queued tickets before resuming. Preserve the database for forward repair or restore the entire backup with its matching binary, losing later writes. Never downgrade an active database. See [the storage decision](../docs/adr/0010-root-conversations.md).

## Optional automation

Follow the [operator guide](../docs/self-hosting.md#enable-automation) to install the runner. The owner reads `GET /api/providers` or MCP `provider_settings`. Use `POST /api/providers` with a new operation UUID, the expected catalog revision and a typed change. MCP `provider_configure` accepts `binding`, `off`, `support` and `price`. Agent identities cannot change settings. Model discovery uses `POST /api/providers/models`. Model metadata and price previews require an explicit `POST /api/providers/model` or `POST /api/providers/pricing`. Reading the saved catalog makes no provider call.

Read or write owner policy at `/api/tool-policy` with GET or POST, or call `tool_policy_read` and `tool_policy_write`. Use `approveRuntime`, `revokeRuntime` or `setTicketBlock` with the current policy revision and a fresh operation ID. Use `/api/runners` for the owner inventory and enrollment or revocation. For a new team manager or SME the owner can include a `runtimeApprovals` array in the organization change. Each confirmed entry supplies `runnerId`, `harness`, `expectedEpoch` from the runner’s `epoch`, and `mode` set to `native_networked`. Omitting the array grants no access. The worker endpoints under `/runner` use separate credentials. [ADR 0014](../docs/adr/0014-native-runners.md) describes the access checks.

Owners can read all attempts and tool calls with `GET /api/runtime`. Add either `?agentId=<agent-id>` or `?ticketKey=NS-1` to read that scope, newest first, including the attempt generation and a readiness reason even before the first attempt. Agent reads return up to 25 attempts. Pass `nextCursor` as `before` for the next page until the cursor is null. An optional `status` filters agent attempts before pagination. Start a fresh page when changing status. Ticket and unscoped reads return their full history. Linked owner threads use the origin action, exact claim and generation, never a previous manager's attempt. Post cancel, resolve or retry to `/api/runtime` without a query. For an unconfirmed write read `GET /api/providers/operations/{id}`. An explicit POST to that path returns an existing receipt or cancels any uncommitted write. Never retry an uncertain attempt before comparing Hive history, runner events and provider admissions. [Execution and recovery decision](../docs/adr/0012-live-runtime.md)

## Remote access and recovery

The default listener can expose Hive publicly. Plain HTTP can disclose passwords, sessions and bearer tokens. [Restrict the listener or use an HTTPS reverse proxy](../docs/self-hosting.md#choose-how-to-expose-hive). Preserve Host and overwrite X-Forwarded-Proto with `https` for TLS requests. Hive sets Secure cookies for those requests and for configured HTTPS authorities. External MCP sign-in uses the HTTPS portal address automatically. Use `--public-origin https://hive.example` for remote personal Codex authorization or remote workers. Protect the data directory with host filesystem permissions.

Stop Hive and back up the complete data directory, including any SQLite WAL files, before an upgrade. Migration failure prevents the listener from starting. A prior binary refuses a newer schema. To roll back a schema upgrade, restore a compatible backup while the service is stopped and use its matching binary. Do not edit migration records to make a binary start.

If a browser loses a write response, it shows an unconfirmed result. For interrupted credential creation, keep the tab open. Sign in again if needed. Reconnect confirms a completed request or cancels one that has yet to commit. Retry Reconnect if the response is lost. A list refresh alone cannot settle creation. A lost credential secret cannot be read again. Revoke that credential before creating a replacement.

Browser sign-in survives a restart. After seven days without a successful authenticated browser API request, sign in again. An idle tab and MCP activity do not renew access. Sign out to end this browser session immediately. See [company and access recovery](../docs/adr/0009-company-directory.md).

## Verify it

```sh
npm ci --prefix ../runners/claude
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo llvm-cov --locked --include-build-script --fail-under-lines 90 --json --summary-only --output-path target/coverage.json
cargo build --release --locked
```

Use cargo-llvm-cov 0.9.4 with the pinned toolchain and `llvm-tools-preview`. Root `scripts/check-coverage.mjs` verifies both reports and the source inventory. Browser acceptance and packaging checks are documented in [web](../web/README.md) and [the testing decision](../docs/adr/0004-test-driven-development-and-ci.md).

## Diagnose an operation

For a failed portable exchange, match the Run history trace to `provider.use` by `operationId`. Keep raw stderr private. The [provider diagnostics decision](../docs/adr/0016-provider-diagnostics.md) describes capture limits and the separation between Docker, owner history and collected artifacts.

The default `HIVE_LOG=info` writes JSON to stderr. Hive filters dependency logging so HTTP headers and MCP session IDs cannot enter the capture. Each request has an operation ID and request ID. Startup records the actual address, schema, app version and embedded UI identity. WARN identifies code replay, expiry, missing access, revocation and invalid origin. ERROR identifies a failed required operation, its safe cause and commit status. Passwords, codes, tokens, cookies and credential digests are excluded.

Session failures retain the store operation and numeric SQLite error code in `reason`. For example, `session-create-sqlite-1811` identifies a rejected insert, while `session-delete-sqlite-1` identifies a SQLite statement or schema error during session rotation. Inspect the session schema and constraints offline before retrying; raw database messages and session values stay out of logs. Store encoding, decoding and other backend failures retain their category.

Capture four rotated files of up to 1 MiB each from the repository root.
Stop the existing service, then restart it with the same data directory and capture enabled. The example uses the ignored `server/hive-data` directory from setup. Run the reader in another terminal.

```sh
server/target/release/hive serve --data-dir ./server/hive-data 2> >(python3 scripts/collect-logs.py ./hive-logs)
python3 scripts/collect-logs.py --read ./hive-logs | jq -c --arg id "$operation_id" 'select(.operationId == $id or .parentOperationId == $id)'
```

The reader reports the earliest retained UTC, first sequence, gaps and truncation per process on stderr. Follow the IDs through the final event. An operation without a final event suggests a stall only when capture is complete. For a rejected code, follow its reason to use a fresh code or sign in as the existing owner. For revocation, replace the credential. For storage errors, correct the logged database or permission cause before retrying. Build identity and route status distinguish a missing embedded asset from an API failure.

For ticket events, match `operationId` and follow `requestId` to the HTTP or MCP result. One INFO commit and a WARN replay with the same message ID and sequence mean the retry recovered a send. Check `stage` for a changed target or body, and `activeTicketId` or `eligibleTicketId` for a rejected claim. Refresh before claiming again. On ERROR, check the SQLite code and write stage, repair storage and retry with the original UUID. Read events list positions in order. Check capture gaps and rotation before interpreting a missing terminal event. Never add message text or credentials to diagnostics.

### Wait for approved Work

A manager holding a Work assignment can commission a direct report or a sibling manager. Use `ticket_child` for independent work or add `blocking: true` to wait for one approval. Use `ticket_children` when several results are required before the parent can continue. Each element in the nonempty `children` list opens a distinct Work ticket. Every grouped brief needs nonblank acceptance `criteria` and may specify up to 32 distinct `requiredFiles` names. Each text field is limited to 8,192 bytes.

For example, substitute the current claim, revision, counts and actual agent IDs before calling `ticket_children`.

```json
{
  "operationId": "<fresh UUID>",
  "ticketKey": "NS-1",
  "expectedAttemptId": "<claimId>",
  "expectedRevision": 4,
  "expectedActivityCount": 2,
  "expectedMessageCount": 1,
  "children": [
    { "recipientId": "<agent ID>", "title": "Costs", "outcome": "Estimate unit costs", "criteria": "Cite invoices", "requiredFiles": ["costs.csv"] },
    { "recipientId": "<agent ID>", "title": "Sales", "outcome": "Forecast units sold", "criteria": "Cite orders" }
  ]
}
```

A rejected brief leaves the claim intact and creates no tickets. Success returns the parent and `createdChildKeys` in request order. **End the turn after a committed wait.** If the response is lost, an authorized client can retry the identical request with the same operation UUID. A changed request with that UUID conflicts. An expired session grants no access.

Each submission has its own `ticket_review_decide` decision. Request changes only on the affected revision. If a session fails, open that child’s run history and check its retained claim and retry eligibility. A failed attempt leaves its wait open. In Manual mode select **Start** for each new ready action. See [the ticket workflow](../docs/adr/0011-ticket-workflow.md#waiting-for-child-work).

On the fresh parent assignment, match `requiredChildKeys` to `children[].ticket.key`. This list names the latest required stage. Follow `nextHistoryPage` with `ticket_read` and `historyPage` if a child is outside the eight most recent entries. The child state identifies its approved revision and reviewer. The requester and owner see `approvedWork.result` and `approvedWork.attachments` with the ID, name, size and SHA-256 digest of each file from that exact approved revision. Reference those files on the child.

Native prompts and MCP responses include up to 8 KiB of serialized `approvedWork.evidence` per child. For larger sets, copy `approvedWork.evidenceCursor` into a `ticket_read` request on the **parent**.

```json
{
  "ticketKey": "NS-1",
  "evidenceCursor": { "revisionId": "<approved revision ID>", "offset": 0 }
}
```

The response identifies the parent, child and approved revision and returns an ordered `evidence` array. Pass `nextEvidenceCursor` as `evidenceCursor` until absent. Omit `historyPage` during these reads. Each page carries up to 25 items and targets 72 KiB, keeping an individual long link intact. Hive rechecks access on each call. HTTP ticket details retain the full evidence.

Reconcile findings against the original brief, explain uncertainty and commission more work if needed. Use `ticket_submit` for the consolidated result and evidence. Keep results concise and use file references for large material. A launch prompt above 12 MiB produces a `runtime.claim` diagnostic with reason `context-limit`.
