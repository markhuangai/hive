# Claude runner

The optional runner executes one Hive claim per Claude Agent SDK session. The owner selects a Claude connection, grants access to a key, approves the HTTPS destination and saves an agent profile before enabling automation. The configured provider receives the ticket context, role, reporting relationships and Hive tool results. Billing and data handling depend on that provider.

Use the [Linux installation and recovery guide](../../docs/self-hosting.md#add-claude-execution) for real work. Review the [Anthropic terms](https://code.claude.com/docs/en/legal-and-compliance), [data usage policy](https://code.claude.com/docs/en/data-usage) and [SDK license notice](CLAUDE-AGENT-SDK-LICENSE.md) first. The image installs the official TypeScript SDK 0.3.341 from the npm lock and checks the unmodified Linux glibc package and Claude Code 2.1.341 executable at build time. Use a provider API key. Personal CLI settings and subscriptions are excluded.

## Process and permissions

The trusted Node 24 service reads the recovery key and service credential from separate files. Hive verifies the configured SHA-256 fingerprint of the SPKI DER public key. Keep an independent offline copy of the private key for every retained backup. Read the [authority and recovery decision](../../docs/adr/0012-live-runtime.md) before changing credentials.

The Compose image runs the trusted parent as UID 0 and GID 10001. Each SDK process runs as UID and GID 10002 in a fresh private directory under the temporary filesystem. Reserve this identity for the worker. It must have no access to the socket directory, service credential or recovery key. Compose waits for an authenticated response from the private status socket. The parent keeps only the capabilities to read mounted credentials, manage worker directories, change user and group, and terminate workers across user IDs. Mount no workspace or database in the runner. Local developer tests under a normal user share that user's permissions and use synthetic credentials only.

```mermaid
sequenceDiagram
  participant Hive
  participant Runner
  participant SDK
  participant Provider
  Hive->>Runner: Start a reserved attempt
  Runner->>Hive: Consume launch for this runner instance
  Runner->>SDK: Start a restricted process
  SDK->>Runner: Discover scoped Hive tools
  Runner->>Hive: Proxy MCP on the private socket
  SDK->>Runner: Request model inference
  Runner->>Hive: Recheck authority for this send
  Hive->>Runner: Approved destination and encrypted key
  Runner->>Provider: HTTPS Messages request
  Provider->>Runner: Stream response
  Runner->>SDK: Relay validated stream
  SDK->>Runner: Call a Hive tool
  Runner->>Hive: Execute under the attempt identity
  Hive->>Runner: Read ordered outcome and exit
```

The child receives two random local handles. One opens its loopback gateway and one authenticates its Hive MCP bridge. The runner checks the connected server and exact tool list before releasing the prompt. It checks the model, effort and tools again on every inference request. Provider default omits the effort field. The only outbound provider operations are the streaming Messages API and a separately authorized model lookup. Both preserve the approved path prefix and reject redirects.

Hive records each admission before the runner opens the validated JWE and injects the key. A refusal or a changed model or effort ends the attempt. The gateway permits at most one SDK retry after HTTP 429 or a server error. Set `HIVE_PROVIDER_RETRIES=0` to prevent that retry. An SDK cost limit is an estimate and may overshoot. Cancellation or a timeout can interrupt a request after the provider received it. Check the durable Hive receipt and any external effects before resolving an uncertain attempt. Only a committed ticket operation changes Hive.

## Private HTTP contract

The services share only the restricted `HIVE_SOCKET_DIR`. Send JSON over HTTP/1.1. Requests to `runner.sock` use the bearer credential from `HIVE_SERVICE_KEY_FILE`. Keep `HIVE_RECOVERY_KEY_FILE` in the runner. The [start schema](src/contract.ts) defines the agent, action, claim, slot, generation, selected settings, limits, tools and short-lived token. The [envelope schema](src/vault.ts) binds company, vault, private owner, secret, version, operation and recovery key.

| Request to the runner | Response |
|---|---|
| `GET /v1/status` | Process instance ID, SPKI PEM and recovery key fingerprint. |
| `POST /v1/validate` | Validate the encrypted candidate locally and return its SHA-256 digest, operation ID and installation ID. |
| `POST /v1/model` | Read one exact model and return the intersection of supported SDK and provider effort levels. No pagination or retry. |
| `POST /v1/start` | Return `running` or `exited`. Repeating the same attempt returns existing status. A conflicting start returns 409. If all 4,096 slots are active, new starts return 503. |
| `GET /v1/status/{attemptId}?after=N` | Return `running`, `exited` or `unknown` with events following sequence N. Omit the cursor for the entire report. |
| `POST /v1/cancel` | Abort by attempt ID and return the current status. Poll until exit. |

On `hive.sock`, the runner sends the attempt token as a bearer credential. Each `POST /v1/launch` or `POST /v1/authorize` includes the attempt and runner instance IDs. Hive consumes a launch once and reevaluates current access for every provider send. The loopback bridge passes only Streamable HTTP MCP traffic to `/mcp`.

Each finished report contains a result or failure at sequence 1 and an exit at sequence 2. Reports include the SDK version and, when available, result subtype and usage. The runner retains up to 4,096 attempts in memory and evicts the oldest finished report first. A restart loses these reports. Rust owns durable claims, tool receipts and reconciliation. Collect each service's JSON stderr independently with [the bounded collector](../../scripts/collect-logs.py). Match `executionAttemptId`, `operationId` and `parentOperationId` across processes.

## Local verification

Build the [embedded Hive release](../../server/README.md) first. Use Linux, Node 24, OpenSSL and Python 3. From this directory run

```sh
npm ci
npm run typecheck
npm test
```

The tests start real Hive, SQLite, MCP and the packaged SDK. Set `HIVE_TEST_BINARY` to an absolute executable path for an instrumented build. The [controlled HTTPS provider](test/provider.ts) uses an ephemeral test certificate, synthetic keys and scripted external responses. It records only the request path, model, effort, tool names and whether the expected key matched. Keep its trust root confined to the test runner. No paid provider account is required.
