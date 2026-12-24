---
status: accepted
---

# Establish owner access through one packaged service

[ADR 0019](0019-operator-networking.md) supersedes the listener, portal access and publication defaults below.

[ADR 0012](0012-live-runtime.md) supersedes the prototype, IndexedDB and dual-build requirements below. Both independent coverage floors remain in force.

The owner approved the complete React UI through PR #47 before the Rust phase. The first service slice establishes one owner independently of company initialization. A host-local single-use enrollment code and a database transaction prevent a remote visitor or concurrent enrollment from replacing that owner.

Axum serves the embedded live React UI, browser session API and official rmcp Streamable HTTP transport on one listener. SQLx and the tower-sessions SQLx store share one SQLite driver and connection pool. Browser cookies and principal-bound MCP bearer credentials have separate lifecycles. Every MCP request checks current credential state, including calls inside an existing transport session. The service validates configured hosts and origins. Remote access requires TLS at a reverse proxy.

The live browser reads only Rust state. A lost write response remains unconfirmed until a read reconciles its outcome. The browser-only prototype stays isolated until live parity is complete. Removing it belongs to issue #19. Importing its records and implementing live company and ticket operations belong to later slices.

Compile the live assets into the executable and validate references during the build. The release smoke test runs the executable with no build tree, Node or frontend files and verifies actual browser and MCP clients. An isolated incremental rebuild proves that a UI-only change invalidates the embedded bundle.

The owner requires automated validation before release. [The testing decision](0004-test-driven-development-and-ci.md) now includes separate 90% executable-line floors across all production frontend and backend code. Unit and integration coverage supports that gate. Production browser and MCP journeys remain required. Coverage cannot establish that all possible behavior is correct, so concurrency, failure and recovery cases have explicit acceptance tests.

[Service setup and diagnosis](../../server/README.md) · [Source issue #6](https://github.com/markhuangai/hive/issues/6)

[Portable hosting](0015-portable-host.md) qualifies this decision for new YAML installations.
