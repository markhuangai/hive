# 0022 · Keep model selection and token usage independent of pricing

## Context

Owners need the provider endpoint, protocol, key, model ID and thinking level to run work. A gateway alias can identify a model without identifying the provider’s billing terms. Requiring rates for that alias blocked valid relay configurations and could give a misleading impression of a spending cap.

## Decision

Hive loads model IDs and labels from the configured provider and retains destination approvals, model support and agent grants. It validates token counts and enforces turn and time limits. Providers handle billing and spending controls. Hive has no pricing lookup, manual rates or dollar limit. This supersedes the pricing provisions of [agent execution](0013-agent-execution.md), [native runners](0014-native-runners.md) and [hosted Root](0021-hosted-root.md).

## Upgrade

[Schema 17](../../server/migrations/0017_retire_model_pricing.sql) removes pricing tables, previews, binding budgets and historical pricing fields. Ticket references, run outcomes, usage counts and enabled states survive. Earlier migrations remain intact for upgrades. Existing enabled work can continue to incur charges without a Hive spending limit. Review upstream controls and follow the [upgrade instructions](../self-hosting.md) before restarting.
