# Architecture decisions

These records explain the decisions behind Hive and the trade-offs that led to them.

- [0001 · Evaluate the React UI before building the Rust backend](0001-ui-before-backend.md)
- [0002 · Track cross-team conversations as linked tickets](0002-conversation-tickets.md)
- [0003 · Give the assignee’s direct manager final approval](0003-direct-manager-approval.md)
- [0004 · Develop features test-first and require CI before merge](0004-test-driven-development-and-ci.md)
- [0005 · Route assistance through managers and retain one ticket through refinement](0005-manager-routed-assistance.md)

- [0006 · Claim each named agent’s work in original ready order](0006-replica-pickup.md)
- [0007 · Unify Work reviews, manager-routed Questions, and same-ticket clarifications](0007-ticket-handoffs.md)
- [0008 · Establish owner access through one packaged service](0008-owner-access-and-release-checks.md)
- [0009 · Persist one company and recover interrupted access](0009-company-directory.md)
- [0010 · Keep root conversations with their Work tickets](0010-root-conversations.md)

- [0011 · Schedule and review live tickets in SQLite](0011-ticket-workflow.md)

- [0012 · Run claimed actions and restore provider access](0012-live-runtime.md)
- [0013 · Keep provider access on the Hive host and hand off files on Work tickets](0013-agent-execution.md)
- [0014 · Run fresh CLI sessions on enrolled workers](0014-native-runners.md)
- [0015 · Run a private server and a paired Claude worker](0015-portable-host.md)
- [0016 · Provider diagnostics and execution traceability](0016-provider-diagnostics.md)
- [0017 · Parallelize CI and build each container image once](0017-parallel-ci-and-build-once-images.md)
- [0018 · Share MCP connections and start each attempt in a fresh environment](0018-mcp-and-agent-environments.md)
- [0019 · Let operators control network exposure](0019-operator-networking.md)
- [0020 · Configure a company through owner MCP](0020-owner-mcp-setup.md)
- [0021 · Keep one Root conversation and schedule team work](0021-hosted-root.md)
- [0022 · Keep model selection and token usage independent of pricing](0022-provider-usage.md)

When a decision changes, link the earlier record to its replacement so readers can follow the history.
