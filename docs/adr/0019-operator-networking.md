---
status: accepted
---

# Let operators control network exposure

Docker port translation and reverse proxies can change the address a browser sees. Checking a fixed list of loopback addresses rejected legitimate sign-ins before authentication. This decision supersedes the publication and ordinary access rules in [0008](0008-owner-access-and-release-checks.md) and [0015](0015-portable-host.md).

Hive serves HTTP on all IPv4 interfaces by default. Operators choose the interface, published port, firewall and TLS termination. Portal, bearer API and bearer MCP clients use any reachable address. Browser writes require a matching Origin. Bearer clients without cookies may omit it. Authentication, permissions, worker isolation and OAuth issuer and callback checks still apply.

A proxy preserves Host and supplies the HTTPS scheme for Secure cookies. Forwarded hostnames cannot select an issuer. A plain HTTP browser may lack the secure-context UUID API, so the portal uses UUID v4 backed by browser randomness.

For [external MCP sign-in](0018-mcp-and-agent-environments.md), the browser returns to the HTTPS portal that started authorization. Derive the callback from the validated portal origin so a proxy can terminate TLS without duplicating its address in Hive. The form checks the browser origin and the server requires the same callback and owner session at completion. HTTP callbacks retain the configured loopback restriction. Personal Codex still uses Hive’s configured OAuth issuer.

## Risk

An upgrade can expose a previously local standalone service. Bind explicitly to loopback or restrict network access before upgrading. Plain HTTP can expose credentials and session cookies. Use a private backend and terminate TLS at a reverse proxy on untrusted networks. Follow [the deployment examples](../self-hosting.md#choose-how-to-expose-hive).
