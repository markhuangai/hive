# Hive provider runner

The optional runner requires Node 24.5 or newer. It executes a claimed Hive action with the Claude Agent SDK or an OpenAI-compatible Chat Completions endpoint. The Hive host handles all provider credentials and requests, including work assigned to a [remote worker](../../docs/self-hosting.md#connect-a-worker). Workers receive the assigned context and tool results. Providers receive the prompt, conversation and any tool results sent on later turns. Check the provider’s billing and data handling terms before enabling automation.

## Set up an agent

1. [Enable automation](../../docs/self-hosting.md#enable-automation). In **Settings**, create a named HTTPS connection and approve the exact destination for a key. Grant an organization key to each intended agent or use an agent’s private key.
2. For Chat Completions, open **Model pricing** on the connection. Enter the exact ID or alias that the gateway accepts and [save a price](#estimate-chat-completions-spend). A profile without a price cannot run.
3. In **Agents**, select the connection and an eligible key explicitly. Enter the model ID, set limits and choose **Provider default** to omit the effort override. For a known model, declare supported levels under **Model support** in Settings. Claude’s **Look up model support** checks the selected destination with the selected key. Provider metadata takes precedence. A model listing alone cannot confirm effort support.
4. Enable automation, save and check **Run history**. A new attempt picks up ordinary profile edits. A revoked key, withdrawn grant, disabled connection or changed destination blocks subsequent sends. Approve a new destination and reselect the key, model, supported level and price before resuming.

| Provider | Saved HTTPS base | Outbound request |
|---|---|---|
| Claude | `https://api.anthropic.com` | `POST /v1/messages` with streaming, or an explicitly requested `GET /v1/models/{id}` |
| OpenAI-compatible | `https://api.openai.com/v1` | `POST /v1/chat/completions` with JSON function calling |
| Gateway example | `https://gateway.example/team/v1` | `POST /team/v1/chat/completions` with the saved alias unchanged |

For example, if the gateway accepts `finance-small`, save that exact alias in both Settings and Agent Detail. A catalog mapping supplies rates only. The request still carries `"model": "finance-small"`. Hive never switches providers automatically or follows provider redirects.

The image pins the official [Claude Agent SDK](https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk/v/0.3.341) and checks the Linux glibc package and Claude Code 2.1.341 executable at build time. Review the [Anthropic terms](https://code.claude.com/docs/en/legal-and-compliance), [data usage policy](https://code.claude.com/docs/en/data-usage) and [SDK license notice](CLAUDE-AGENT-SDK-LICENSE.md). Use a provider API key. Personal CLI settings and subscriptions are excluded.

The [Chat Completions adapter](src/openai.ts) uses [OpenAI Node 7.74.0](https://www.npmjs.com/package/openai/v/7.74.0) with per-send authorization, logging off and SDK retries disabled. It sends `model`, `messages`, scoped function `tools` and only a selected, supported `reasoning_effort`. The endpoint must return one nonstreaming choice. A tool response uses `finish_reason: "tool_calls"` and distinct call IDs with JSON object arguments. Hive validates names and arguments, invokes tools serially through [MCP 1.32.2](https://www.npmjs.com/package/@modelcontextprotocol/sdk/v/1.32.2), and returns each result by `tool_call_id`. The limits are 64 calls per response, 4 MiB per provider response, 1 MiB per tool result and 16 MiB per inference request.

A terminal Hive operation ends the attempt immediately. A text-only `stop` leaves the attempt without a submission. Work still requires a written result, note or link, and direct-manager review.

## Estimate Chat Completions spend

Use **Look up price** with a [models.dev](https://models.dev/) provider and model ID. Check the source, timestamp, text rates and context tiers before **Save catalog price**. A preview expires after 15 minutes. Only an explicit lookup fetches the [public catalog](https://models.dev/api.json) from the Hive host, without credentials, aliases or ticket data. The lookup rejects redirects, times out after 15 seconds and caps the JSON at 16 MiB. A failed refresh leaves the last accepted rates intact.

For offline pricing, enter input and output USD per million text tokens and select **Save custom price**. Zero means free. A custom price replaces all catalog tiers and survives a later refresh. **Restore catalog price** reactivates the last saved catalog rates. Each attempt retains its original source, rates and revision.

The [estimator](src/pricing.ts) applies the highest context tier whose threshold is at or below the request’s prompt token count. A legacy `context_over_200k` rate applies from 200,000 tokens only when the catalog has no explicit tiers.

| Reported usage | How Hive charges it |
|---|---|
| `prompt_tokens` | Ordinary input rate after subtracting reported cache reads and writes. |
| `prompt_tokens_details.cached_tokens` and `cache_write_tokens` | Each subset is counted once at its own rate or the input rate if omitted. |
| `completion_tokens` and `completion_tokens_details.reasoning_tokens` | Ordinary output rate plus the reasoning subset at its own rate. The ordinary output rate applies when no separate reasoning price exists. |
| `total_tokens`, when present | Must equal prompt plus completion tokens. Counts must be nonnegative integers and subsets must fit their totals. |

For example, 15 input tokens at $1 and 8 output tokens at $2 per million cost an estimated $0.000031. Missing or inconsistent usage stops further inference and leaves the total unknown. Reaching the estimated budget stops the next request. The last request may exceed the limit. Claude uses its SDK estimate. Check actual provider charges for service tiers, batch discounts, media, separately billed tools, taxes or custom gateway pricing.

## Process and permissions

The trusted Node service reads the recovery key and service credential from separate files. Hive verifies the configured SHA-256 fingerprint of the SPKI DER public key. Keep an independent offline copy of the private key for every retained backup. Read the [authority and recovery decision](../../docs/adr/0012-live-runtime.md) before changing credentials.

The Compose image runs the trusted parent as UID 0 and GID 10001. Each SDK process runs as UID and GID 10002 in a fresh private directory under the temporary filesystem. Reserve this identity for the worker. It must have no access to the socket directory, service credential or recovery key. Compose waits for an authenticated response from the private status socket. The parent keeps only the capabilities to read mounted credentials, manage worker directories, change user and group, and terminate workers across user IDs. Mount no workspace or database in the runner. Local developer tests under a normal user share that user's permissions and use synthetic credentials only.

```mermaid
sequenceDiagram
  participant Hive
  participant Worker
  participant Relay
  participant Provider
  Hive->>Worker: Reserve a local or remote attempt
  Worker->>Hive: Confirm launch and list scoped MCP tools
  Worker->>Relay: Request inference through the Hive host
  Relay->>Hive: Check the claim and provider access for this send
  Hive->>Relay: Supply approved destination and encrypted key
  Relay->>Provider: Send the authorized HTTPS request
  Provider->>Relay: Return stream or Chat Completions JSON
  Relay->>Worker: Return the model response
  Worker->>Hive: Run a scoped tool and report exit
```

Only the trusted host relay opens the validated JWE. Each Claude subprocess receives random local handles for its loopback gateway and MCP bridge. Both adapters check the exact tool list, model and effort. External Files, Web and Shell permissions start off. See [tool isolation](../../docs/self-hosting.md#isolate-agent-tools) and [Work handoffs](../../docs/self-hosting.md#hand-off-a-file).

The host permits at most one transient retry per attempt after HTTP 429 or a server error, with fresh authorization. Set `HIVE_PROVIDER_RETRIES=0` on the host to disable it. Hive does not retry uncertain tool effects. Cancellation or timeout may interrupt a request after it reaches the provider. Check durable receipts and external effects before resolving an uncertain attempt.

## Private HTTP contract

The services share only the restricted `HIVE_SOCKET_DIR`. Send JSON over HTTP/1.1. Requests to `runner.sock` use the bearer credential from `HIVE_SERVICE_KEY_FILE`. Keep `HIVE_RECOVERY_KEY_FILE` in the runner. The [start schema](src/contract.ts) defines the agent, action, claim, slot, generation, selected settings, limits, tools and short-lived token. The [envelope schema](src/vault.ts) binds company, vault, private owner, secret, version, operation and recovery key.

| Request to the runner | Response |
|---|---|
| `GET /v1/status` | Process instance ID, SPKI PEM and recovery key fingerprint. |
| `POST /v1/validate` | Validate the encrypted candidate locally and return its SHA-256 digest, operation ID and installation ID. |
| `POST /v1/model` | Read one exact model and return the intersection of supported SDK and provider effort levels. No pagination or retry. |
| `POST /v1/pricing` | Preview rates for one exact public catalog entry. |
| `POST /v1/reserve` | Reserve a remote attempt on the host relay until its deadline. |
| `POST /v1/relay` | Authorize and forward one inference request for a reserved attempt. |
| `POST /v1/start` | Return `running` or `exited`. Repeating the same attempt returns existing status. A conflicting start returns 409. If all 4,096 slots are active, new starts return 503. |
| `GET /v1/status/{attemptId}?after=N` | Return `running`, `exited` or `unknown` with events following sequence N. Omit the cursor for the entire report. |
| `POST /v1/cancel` | Abort by attempt ID and return the current status. Poll until exit. |

On `hive.sock`, the runner sends the attempt token as a bearer credential. Each `POST /v1/launch` or `POST /v1/authorize` includes the attempt and runner instance IDs. Hive consumes a launch once and reevaluates current access for every provider send. The loopback bridge forwards scoped Streamable HTTP MCP traffic to `/mcp`. The worker uses `/v1/tool` for external call receipts and `/v1/attachments` for authorized transfers.

Each finished report contains a result or failure at sequence 1 and an exit at sequence 2. Reports include the SDK version and, when available, result subtype and usage. The runner retains up to 4,096 attempts in memory and evicts the oldest finished report first. A restart loses these reports. Rust owns durable claims, tool receipts and reconciliation. Collect each service's JSON stderr independently with [the bounded collector](../../scripts/collect-logs.py). Match `executionAttemptId`, `operationId` and `parentOperationId` across processes.

## Local verification

Build the [embedded Hive release](../../server/README.md) first. Use Linux, Node 24.5 or newer, OpenSSL and Python 3. From this directory run

```sh
npm ci
npm run typecheck
npm test
```

For the Chat Completions adapter alone, run `node --test test/openai.test.ts`. To exercise its full ticket flow, run `node --test --test-name-pattern 'OpenAI assignment' test/runner.test.ts`.

The integration tests start real Hive, SQLite, MCP and the packaged SDKs. Set `HIVE_TEST_BINARY` to an absolute executable path for an instrumented build. The [controlled HTTPS provider](test/provider.ts) uses an ephemeral test certificate, synthetic keys and scripted external responses. It records only the request path, model, effort, tool names and whether the expected key matched. Keep its trust root confined to the test runner. No paid provider account is required.
