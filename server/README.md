# Hive service

Use Rust 1.100.1 and Node 24. Build the browser assets before compiling the service.

```sh
npm ci --prefix ../web
npm run build:live --prefix ../web
cargo build --release --locked
./target/release/hive serve --data-dir ./hive-data
```

The service binds to `127.0.0.1:4183`. It serves the embedded UI, browser API and `/mcp` from the same listener. The executable needs no Node, build tree or external frontend files at runtime. The separate prototype remains available through `web/`.

## Claim the instance

Run this command on the host with access to the data directory. Keep its output private.

```sh
./target/release/hive enroll-code --data-dir ./hive-data
```

Open the UI, enter that code and a password of 12 to 256 bytes, then sign in. A code expires after ten minutes and can establish only one owner. The database retains the owner across restarts. Enter the company and root manager names to create the first board. Existing prototype data is never imported automatically.

Create an MCP credential in the UI and store the secret securely. Configure your MCP client for Streamable HTTP at `http://127.0.0.1:4183/mcp` with that bearer token. Use `identity` to check the caller and company. An owner can instead call `company_setup` with `companyName`, `rootManagerName` and a fresh UUID as `operationId`. Reuse that UUID and the same inputs on retry. Read the current revision with `organization_read` before calling `organization_edit`. Refresh after a stale revision. Use `agent_credential_mint` and `agent_credential_revoke` or the agent profile to manage access. Agents can call `identity` and `directory`. Revoking a credential denies the next request, including inside an existing MCP session. The browser session uses a separate cookie.

## Remote access and recovery

Put TLS on a reverse proxy. Keep the service listener reachable only by that proxy and trusted host processes. Configure an exact HTTPS public origin with `--public-origin https://hive.example`; this enables Secure cookies. Preserve the public Host header. The service does not trust forwarded headers and requires a matching Origin on browser writes. Native MCP clients may omit Origin. A non-loopback listener requires a configured public origin. Protect the data directory with host filesystem permissions.

Stop Hive and back up the complete data directory, including any SQLite WAL files, before an upgrade. Migration failure prevents the listener from starting. A prior binary refuses a newer schema. To roll back a schema upgrade, restore a compatible backup while the service is stopped and use its matching binary. Do not edit migration records to make a binary start.

If a browser loses a write response, it shows an unconfirmed result. For interrupted credential creation, keep the tab open. Sign in again if needed. Reconnect confirms a completed request or cancels one that has yet to commit. Retry Reconnect if the response is lost. A list refresh alone cannot settle creation. A lost credential secret cannot be read again. Revoke that credential before creating a replacement.

Browser sign-in survives a restart. After seven days without a successful authenticated browser API request, sign in again. An idle tab and MCP activity do not renew access. Sign out to end this browser session immediately. See [company and access recovery](../docs/adr/0009-company-directory.md).

## Verify it

```sh
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test --locked
cargo llvm-cov --locked --include-build-script --fail-under-lines 90 --json --summary-only --output-path target/coverage.json
cargo build --release --locked
```

Use cargo-llvm-cov 0.9.4 with the pinned toolchain and `llvm-tools-preview`. Root `scripts/check-coverage.mjs` verifies both reports and the source inventory. Browser acceptance and packaging checks are documented in [web](../web/README.md) and [the testing decision](../docs/adr/0004-test-driven-development-and-ci.md).

## Diagnose an operation

The default `HIVE_LOG=info` writes JSON to stderr. Hive filters dependency logging so HTTP headers and MCP session IDs cannot enter the capture. Each request has an operation ID and request ID. Startup records the actual address, schema, app version and embedded UI identity. WARN identifies code replay, expiry, missing access, revocation and invalid origin. ERROR identifies a failed required operation, its safe cause and commit status. Passwords, codes, tokens, cookies and credential digests are excluded.

Session failures retain the store operation and numeric SQLite error code in `reason`. For example, `session-create-sqlite-1811` identifies a rejected insert, while `session-delete-sqlite-1` identifies a SQLite statement or schema error during session rotation. Inspect the session schema and constraints offline before retrying; raw database messages and session values stay out of logs. Store encoding, decoding and other backend failures retain their category.

Capture four rotated files of up to 1 MiB each from the repository root.
Stop the existing service, then restart it with the same data directory and capture enabled. The example uses the ignored `server/hive-data` directory from setup. Run the reader in another terminal.

```sh
server/target/release/hive serve --data-dir ./server/hive-data 2> >(python3 scripts/collect-logs.py ./hive-logs)
python3 scripts/collect-logs.py --read ./hive-logs | jq -c --arg id "$operation_id" 'select(.operationId == $id or .parentOperationId == $id)'
```

The reader reports the earliest retained UTC, first sequence, gaps and truncation per process on stderr. Follow the IDs through the final event. An operation without a final event suggests a stall only when capture is complete. For a rejected code, follow its reason to use a fresh code or sign in as the existing owner. For revocation, replace the credential. For storage errors, correct the logged database or permission cause before retrying. Build identity and route status distinguish a missing embedded asset from an API failure.
