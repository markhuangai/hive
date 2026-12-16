# Hive host relay and CLI workers

[Portable installations](../../docs/self-hosting.md#private-server-and-claude-worker) send assignment requests to the Rust server directly. The Claude image selects and verifies Claude Code 2.1.347 with `--portable-container`. Older deployments can still select the signed CLI explicitly with `--claude-version 2.1.347`. The relay instructions below cover existing installations.

The [server image](../../Dockerfile) includes the private Node 24 relay. It holds the recovery key and authenticates requests to approved HTTPS destinations. Workers connect through the local worker socket or remote HTTPS. A worker runs one CLI variant with one or more physical slots. Each assignment launches a new CLI with its own temporary directories and local authenticated provider and MCP endpoints.

| Worker | Saved base | Provider requests |
|---|---|---|
| Claude Code | `https://api.anthropic.com` | `/v1/messages` and `/v1/models` |
| Codex | `https://api.openai.com/v1` | `/responses` and `/models` |

Gateway prefixes and aliases are retained. Use a streaming endpoint matching the selected protocol. Subscription logins and Chat Completions are unsupported. Codex 0.177.4 ships with its [license](CODEX-LICENSE) and [notice](CODEX-NOTICE). [Install Claude Code at deployment](../../docs/self-hosting.md#install-claude-code-at-deployment) and review [Anthropic’s terms](https://code.claude.com/docs/en/legal-and-compliance).

## Set up an agent

Follow the [operator guide](../../docs/self-hosting.md#enable-automation). Approve the key destination, grant access, save a price for the exact model and approve native execution at the installation and agent scopes. Use separate workers for different trust domains. Networked Bash can read selected session secrets. A cancelled job may already have performed external actions.

## Estimate spend

Use **Look up price** with a [models.dev](https://models.dev/) provider and model ID. Check the source, timestamp, text rates and context tiers before **Save catalog price**. A preview expires after 15 minutes. Only an explicit lookup fetches the [public catalog](https://models.dev/api.json) from the Hive host, without credentials, aliases or ticket data. The lookup rejects redirects, times out after 15 seconds and caps the JSON at 16 MiB. A failed refresh leaves the last accepted rates intact.

For offline pricing, enter input and output USD per million text tokens and select **Save custom price**. Zero means free. A custom price replaces all catalog tiers and survives a later refresh. **Restore catalog price** reactivates the last saved catalog rates. Each attempt retains its original source, rates and revision.

The [estimator](src/pricing.ts) applies the highest context tier whose threshold is at or below the request’s prompt token count. A legacy `context_over_200k` rate applies from 200,000 tokens only when the catalog has no explicit tiers.

| Reported usage | How Hive charges it |
|---|---|
| `prompt_tokens` | Ordinary input rate after subtracting reported cache reads and writes. |
| `prompt_tokens_details.cached_tokens` and `cache_write_tokens` | Each subset is counted once at its own rate or the input rate if omitted. |
| `completion_tokens` and `completion_tokens_details.reasoning_tokens` | Ordinary output rate plus the reasoning subset at its own rate. The ordinary output rate applies when no separate reasoning price exists. |
| `total_tokens`, when present | Must equal prompt plus completion tokens. Counts must be nonnegative integers and subsets must fit their totals. |

For example, 15 input tokens at $1 and 8 output tokens at $2 per million cost an estimated $0.000031. Missing or inconsistent usage stops further inference and leaves the total unknown. Reaching the estimated budget stops the next request. The last request may exceed the limit. Check actual provider charges for service tiers, batch discounts, media, separately billed tools, taxes or custom gateway pricing.

## Process and permissions

The [worker](src/remote.ts) checks the CLI and Landlock before enrollment. The [Linux helper](../../server/src/bin/hive-session.rs) restricts filesystem access, reaps descendants and transfers selected files under the session identity. The supervisor quarantines a slot after an unconfirmed cleanup. Drain the worker and recreate it with empty scratch storage. Investigate pending operations before retrying. See [ADR 0014](../../docs/adr/0014-native-runners.md).

Use `ticket_progress` for nonterminal Work updates. Publish a regular file with `attachment_publish` and retain its receipt. A terminal Hive write determines the ticket outcome. CLI output alone cannot submit work. Sessions discard unreported changes and local history.

## Local verification

Install dependencies with `npm ci` and run `npm run typecheck` and `npm test`. From the repository root, follow [the deployment checks](../../docs/self-hosting.md#verify-the-installation) for both real CLIs, Compose recovery and remote handoff. Use controlled providers and synthetic credentials. Keep raw logs private.
