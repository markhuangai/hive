# Hive host relay and CLI workers

[Portable installations](../../docs/self-hosting.md#private-server-and-claude-worker) send assignment requests to the Rust server directly. The Claude image selects and verifies Claude Code 2.1.347 with `--portable-container`. Older deployments can still select the signed CLI explicitly with `--claude-version 2.1.347`. The relay instructions below cover existing installations.

The [server image](../../Dockerfile) includes the private Node 24 relay. It holds the recovery key and authenticates requests to approved HTTPS destinations. Workers connect through the local worker socket or remote HTTPS. A worker runs one CLI variant with one or more physical slots. Each assignment launches a new CLI with its own temporary directories and local authenticated provider and MCP endpoints.

| Worker | Saved base | Provider requests |
|---|---|---|
| Claude Code | `https://api.anthropic.com` | `/v1/messages` and `/v1/models` |
| Codex | `https://api.openai.com/v1` | `/responses` and `/models` |

Gateway prefixes and aliases are retained. Use a streaming endpoint matching the selected protocol. Subscription logins and Chat Completions are unsupported. Codex 0.177.4 ships with its [license](CODEX-LICENSE) and [notice](CODEX-NOTICE). [Install Claude Code at deployment](../../docs/self-hosting.md#install-claude-code-at-deployment) and review [Anthropic’s terms](https://code.claude.com/docs/en/legal-and-compliance).

## Set up an agent

Follow the [operator guide](../../docs/self-hosting.md#enable-automation). Approve the key destination, grant access, select the model and approve native execution at the installation and agent scopes. Use separate workers for different trust domains. Networked Bash can read selected session secrets. A cancelled job may already have performed external actions.

## Usage and limits

The [usage parser](src/usage.ts) checks input and output token totals, including cache and reasoning subsets. Missing or inconsistent usage stops further inference and leaves the total unknown. Hive enforces time and turn limits. Configure any spending limits at the provider. See [ADR 0022](../../docs/adr/0022-provider-usage.md).

## Process and permissions

The [worker](src/remote.ts) checks the CLI and Landlock before enrollment. The [Linux helper](../../server/src/bin/hive-session.rs) restricts filesystem access, reaps descendants and transfers selected files under the session identity. The supervisor quarantines a slot after an unconfirmed cleanup. Drain the worker and recreate it with empty scratch storage. Investigate pending operations before retrying. See [ADR 0014](../../docs/adr/0014-native-runners.md).

Use `ticket_progress` for nonterminal Work updates. Publish a regular file with `attachment_publish` and retain its receipt. A terminal Hive write determines the ticket outcome. CLI output alone cannot submit work. Sessions discard unreported changes and local history.

## Local verification

Install dependencies with `npm ci` and run `npm run typecheck` and `npm test`. From the repository root, follow [the deployment checks](../../docs/self-hosting.md#verify-the-installation) for both real CLIs, Compose recovery and remote handoff. Use controlled providers and synthetic credentials. Keep raw logs private.
