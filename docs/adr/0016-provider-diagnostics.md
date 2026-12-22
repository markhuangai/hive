# Provider diagnostics and execution traceability

A gateway can reject the combination of function tools and reasoning even when a text-only request succeeds. A generic rejection leaves the operator unable to identify the incompatible route. Hive needs the original explanation locally and a durable summary for the owner.

## Decision

The service communicating with the provider owns the diagnostic. Apply this policy to discovery, connection tests, inference and new integrations. Keep runner execution, tool decisions and ticket commits correlated by attempt and operation. Execution events record outcomes and reasons without copying tool arguments or ticket writes. Private provider response captures can contain proposed tool arguments, including when a stream fails before completion. A provider success alone cannot establish a committed ticket operation.

```mermaid
flowchart LR
    Provider -->|response| Hive
    Hive -->|bounded response and trace| Docker
    Hive -->|status, category and trace| Events
    Events -->|attempt history| Portal
    Docker -->|omit responseBody| Collector
```

**Sensitive attempts.** Under [ADR 0018](0018-mcp-and-agent-environments.md), portable inference omits response bodies at every log level when the attempt carries a registry profile or session environment bindings. A provider can echo setup data or tool results even in a rejection. Retain the trace, outcome, duration and fixed reason. The capture policy below applies to ordinary responses.

- ERROR records the original failure response when available. WARN identifies retries and recoverable failures. INFO records dispatch, status, timing and confirmed usage. DEBUG enables successful response bodies on the portable server and legacy relay.
- Capture up to 8 KiB per response. Stop reading an HTTP rejection after two seconds. Mark incomplete captures with `truncated`. Stream forwarding and usage checks remain independent of capture limits.
- Mask configured credentials before emission. Normalize alternate JSON escape sequences before matching credentials and withhold ambiguous fragments when decoding fails. Do not log request bodies, headers or credentials. Keep response bodies in private service logs only. Strip `responseBody` before writing a collected artifact.
- For inference, persist only the HTTP status when available, duration, a fixed reason and the exchange UUID on the originating attempt. Match the portal trace to `operationId` on the portable server or `requestId` on the legacy relay and check `executionAttemptId`. Automatic retries share the exchange ID. Owner retries create a new attempt. Older attempts remain readable without details. Store confirmed summaries with the usage receipt so acknowledgement requires a single commit. Limit the wait for portable failure history to 250 ms and log unconfirmed writes.

Record a rejected outgoing tool inventory as local request validation with an exchange UUID and no upstream status. On a portable installation, report an exhausted turn allowance as `turn-limit` with the same trace information. Reserve `unexpected-retry` for requests that violate the exchange sequence. A local denial adds no provider charge or missing receipt.

A portable ticket commit fences the attempt immediately. Only a stream already dispatched under that attempt may finish recording its usage while its lease, runner, grant and provider remain valid. Match sends to usage by exchange UUID. A missing receipt makes the totals incomplete, including on historical attempts. A retry of the same exchange shares its receipt.

Load agent history when the owner opens its tab. Page by start time and insertion order so attempts with identical timestamps stay distinct. Select the page before loading its tool activity and provider summaries. This bounds each agent history response while keeping direct links to specific ticket attempts available.

## Risk

Provider output can contain personal data or echoed prompts. Restrict Docker access and retention. Treat raw logs as confidential even after masking. An oversized or stalled error can tie up a worker, so cap both bytes and time. A failed request may have consumed tokens. Preserve existing retry rules and never infer usage from a diagnostic.

See [portable hosting](0015-portable-host.md) and [operator guidance](../self-hosting.md#provider-diagnostics).
