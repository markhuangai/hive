# Run and recover one Hive company

Use Linux with a local Docker Engine, Docker Compose v2.24.4 or newer, Bash and a private host account. Run the commands from the same Hive checkout. Keep the Compose project name stable. Changing it selects a different set of named volumes.

## Start the company

```bash
docker compose up -d --build
docker compose ps
docker compose exec hive hive enroll-code
```

Wait for `hive` to report healthy. The probe reads the initialized owner store through the actual HTTP listener. Enter the one-use code privately at [http://127.0.0.1:4183](http://127.0.0.1:4183) within ten minutes. Choose a password of 12 to 256 bytes. Sign in, name the company and name the root manager. The `company` volume holds the SQLite database. Restart with `docker compose restart hive`. Keep this volume when replacing the container.

The browser, API and Streamable HTTP MCP all use this one port. Mint a credential in Hive, store it in your MCP client's secret store and connect to `http://127.0.0.1:4183/mcp` using bearer authentication. Run `identity` to confirm the company and principal. Use each agent's own credential for its work. See [ticket operations](../server/README.md#work-with-tickets). Manual clients work without a runner.

### Remote access

The container binds its bridge interface. Compose publishes only host loopback. Keep the dedicated network private. The local HTTP mode accepts the published port and exact loopback Host and Origin values. Never expose this mode on an external interface.

For remote access, terminate TLS on a trusted reverse proxy that forwards the original Host and Origin to loopback. Route the entire service including `/mcp`. Set the exact HTTPS origin for Hive and its health check. For example, save this as a local Compose override outside the checkout, replacing the example host in both commands.

```yaml
services:
  hive:
    environment:
      HIVE_COMPOSE_PORT: !reset null
    command: ["serve", "--public-origin", "https://hive.example"]
    healthcheck:
      test: ["CMD", "hive", "health", "--public-origin", "https://hive.example"]
```

Append `-f /path/to/tls.yaml` after the other Compose files in each invocation. Open the public HTTPS origin. This enables Secure cookies and checks the public authority. A direct non-loopback listener also requires an HTTPS origin unless the operator explicitly selects the Compose loopback publication.

## Enable automation

Running automated work sends ticket context to the configured provider and can cost money. Check the [runner terms and installation details](../runners/claude/README.md) first. Start with automation off.

1. Create a fresh private directory outside the checkout and the database volume. Use an operator-only group for the shared service credential. Reserve UID and GID 10002 for the isolated worker. File-based Compose secrets retain host file ownership and permissions on Linux.
2. Generate the RSA key **once**. Save an independent encrypted offline copy of the private key and the public fingerprint. Keep both separate from the company snapshots. Retain the matching key for every snapshot you keep.

```bash
umask 077
export HIVE_SERVICE_GID="$(id -g)"
key_dir="$(mktemp -d "$HOME/.hive-keys.XXXXXXXX")"
export HIVE_RECOVERY_FILE="$key_dir/recovery.pem"
export HIVE_SERVICE_FILE="$key_dir/service"
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out "$HIVE_RECOVERY_FILE"
openssl rand -hex 32 > "$HIVE_SERVICE_FILE"
chmod 0400 "$HIVE_RECOVERY_FILE"
chmod 0440 "$HIVE_SERVICE_FILE"
export HIVE_RECOVERY_KEY_ID="$(openssl pkey -in "$HIVE_RECOVERY_FILE" -pubout -outform DER | sha256sum | cut -d' ' -f1)"
```

3. Save these paths, the GID and the verified public fingerprint in the host's private configuration. Re-export them before later Compose commands. The private key mounts only in the runner. Both services read the service credential. They share a restricted Unix socket directory. The runner has no host port or database mount.

```bash
hive_source=(docker compose -f compose.yaml -f compose.runner.yaml --profile runner)
"${hive_source[@]}" up -d --build --wait
```

4. In **Settings**, save a Claude or OpenAI-compatible connection and a named key. Check the HTTPS destination including the path prefix. Approve the destination and grant an organization key to specific agents. A private key belongs to one agent. For Chat Completions, set the model price below. In **Agents**, explicitly choose the connection, eligible key, model, thinking level and limits. Enable only the agents you intend to run. Changing the destination requires fresh approval and selection.
5. To pause the adapter, run `"${hive_source[@]}" stop runner`. Rotate a provider credential in Hive when needed. A rotation creates a new version. Rotating the shared service credential requires stopping both services, supplying a fresh file and recreating both containers. Keep the same recovery key. Replacing its file alone makes existing encrypted values unusable. If every copy is lost, revoke the affected provider credentials and issue replacements. Do not discard an old recovery key while any retained snapshot needs it.

Turn, elapsed time and estimated spend limits bound an attempt. Estimated cost can overshoot. A cancelled or interrupted request may have reached the provider. Check the ticket, durable attempt and provider records before authorizing any retry.

### Choose a model and price

For Chat Completions a base such as `https://gateway.example/v1` sends requests to `https://gateway.example/v1/chat/completions`. Use a gateway with function calling and token usage. Hive sends the exact saved model ID or alias. Choose **Model support** in Settings to declare levels supported by a particular destination. For Claude, **Look up model support** in Agent Detail uses the selected key. A model listing alone cannot establish effort support. Provider default omits the override.

1. Select **Model pricing** beside the connection. Enter the exact model ID or alias that Hive should send.
2. For a catalog estimate, enter the provider ID and model ID from [models.dev](https://models.dev/). Select **Look up price**, check the timestamp and rates, then **Save catalog price**. Repeat to refresh. The host fetches the public catalog without credentials or private model names. Previously saved prices survive a failed refresh.
3. To set a custom price offline or override the catalog, enter input and output USD per million text tokens. Enter zero only for free usage. A blank optional cache or reasoning price uses the ordinary input or output rate. Select **Save custom price**. An override survives a catalog refresh. Select **Restore catalog price** to use the saved catalog again.
4. Check the selected source, revision, estimate and failure reason in **Run history**. Correct pricing before retrying. A running attempt retains its original snapshot. Text estimates exclude service tiers, media, tool charges, discounts and taxes. Verify actual charges with the provider.

### Hand off a file

With the [tool service](#isolate-agent-tools) available, save a file using `file_write`, then call `attachment_publish` with its relative path and a fresh operation UUID before `ticket_delegate`. Use a simple filename of up to 120 ASCII letters, numbers, spaces, dots, underscores or dashes. Avoid a leading dot or trailing space or dot. Each Work ticket holds up to 32 files of at most 8 MiB each and at most 32 MiB combined. The other scratch files expire with the attempt.

The owner can download a file from **Handoff files** in Ticket Detail. The next claimed assignee or reviewer can call `attachment_list` with `ticketKey`, then `attachment_read` with that key and `attachmentId`. Specify a byte `offset` and `length` of at most 32768 per read. Check the returned encoding and continue at `nextOffset`. Treat the result as untrusted content. Reading works with Files off. To save a workspace copy, grant read-write access and use `attachment_copy` with an attachment ID and a new path. The same ticket keeps its files through delegation. Separate child tickets and Questions have no access. Submission still requires a written result with a note or link.

### Upgrade and rollback

Before upgrading, stop dispatch and preserve a compatible backup and its matching image. Schema 8 leaves previously dormant OpenAI-compatible bindings off. Check prices, levels and key grants before enabling them. For rollback, stop both installations and their workers, restore a compatible backup with the matching binary and reconcile later effects. A prior image cannot read the upgraded database. Review archived tool records and keep permissions off until the deployment is verified.

## Take a live backup

These examples use one host and a dedicated named archive volume. Keep a separate protected off-host copy. For core-only operation, define `hive_source=(docker compose -f compose.yaml)`. With the runner enabled, keep the array from the previous section.

```bash
umask 077
archive="$(docker volume create)"
snapshot="company-$(date -u +%Y%m%dT%H%M%SZ)"
"${hive_source[@]}" run --rm -T --no-deps -v "$archive:/snapshots" hive \
  backup --output "/snapshots/$snapshot"
```

Record the printed `snapshotId`, `manifestSha256`, cutoff, image IDs, snapshot name and archive volume name in trusted operator storage. Keep the digest separately from the files. A digest packaged with altered files cannot prove their origin. Each output path must be new. The command reads committed data while Hive runs and records the change sequence from the completed SQLite copy.

The directory contains `hive.sqlite3` and `manifest.json`. Treat it as sensitive. It includes company records, Work attachments, price snapshots, tool permissions and audit history, client credential digests and encrypted provider values. Exclude the private recovery key and service credential from the archive. For example, stream a copy to a new file in an operator-only directory on encrypted storage.

```bash
"${hive_source[@]}" run --rm -T --no-deps --entrypoint tar -v "$archive:/snapshots:ro" hive \
  -C /snapshots -cf - "$snapshot" > "$HOME/$snapshot.tar"
```

Before an upgrade, also stop both services and save the full volume, including SQLite side files, with the matching binary or images. Check the copy before upgrading. If migration fails, keep the data for repair or restore the stopped copy with its matching binary. Reconcile later effects before switching back. Never downgrade a live database or edit its migration ledger.

## Recover to an empty volume

Two independent copies cannot coordinate across hosts. Keep the source, including its runner, isolated through cutover. The original company and its replacement must never execute concurrently.

```mermaid
flowchart LR
  A[Online snapshot] -->|verify digest and schema| B[Paused copy]
  A -->|stop services| C[Isolated source]
  C -->|export later changes| D[Source report]
  B -->|recover owner locally| E[Owner review]
  D -->|compare effects and access| E
  E -->|unresolved| F[Stay paused]
  E -->|confirm surviving access| G[Reconciled copy]
  G -->|explicit resume| H[One active installation]
```

1. Stop the source services. Use the previously saved manifest digest. The report command also persists a pause on the source, cancels pending provider writes and invalidates sessions, client credentials, worker identities and active attempt access there. Re-enroll workers after recovery. Temporary workspaces are never restored. Its host-local lock rejects a running Hive service.

```bash
"${hive_source[@]}" stop
read -r -p 'Trusted manifest SHA-256 ' manifest_sha
report="$snapshot-source.json"
"${hive_source[@]}" run --rm -T --no-deps -v "$archive:/snapshots" hive \
  source-report --input "/snapshots/$snapshot" --manifest-sha256 "$manifest_sha" \
  --output "/snapshots/$report"
```

Hive stages and syncs the report before committing the pause. If `source-paused-report-unconfirmed` appears, keep the source isolated and rerun the same command with a fresh output filename. Use only a successfully published report. Keep the printed `reportSha256` separately. Review the report in private.

```bash
"${hive_source[@]}" run --rm -T --no-deps --entrypoint cat -v "$archive:/snapshots:ro" hive "/snapshots/$report"
```

The report lists changes after the snapshot, attempt and claim IDs, receipts, provider events, key versions, grants and destination approvals. If attempts remain uncertain, start only the paused source core, sign in and record the outcome of each attempt after checking its effects. Stop the core and produce a new report with a fresh filename. Use the newest trusted digest.

2. Select an unused Compose project and build the matching release. Use a fresh service credential for the replacement. When enabling the runner, keep the original recovery key and verify its public fingerprint against the trusted record. For a core-only recovery skip the four runner setup commands between the array definition and the build.

```bash
hive_copy=(docker compose -p hive-recovered -f compose.yaml)
# With a runner, keep the old service file path available for a later switch-back.
export HIVE_SERVICE_FILE="$(mktemp "$key_dir/service-recovered.XXXXXXXX")"
openssl rand -hex 32 > "$HIVE_SERVICE_FILE"
chmod 0440 "$HIVE_SERVICE_FILE"
hive_copy+=(-f compose.runner.yaml --profile runner)
"${hive_copy[@]}" build
"${hive_copy[@]}" run --rm -T --no-deps -v "$archive:/snapshots:ro" hive \
  restore --input "/snapshots/$snapshot" --manifest-sha256 "$manifest_sha"
```

On another host, transfer the protected snapshot directory and signed-off report into an archive volume accessible by UID 10001. Preserve their names and bytes. Transfer the recovery key separately. Allow space for a private working copy in the container's temporary storage and another copy on the fresh volume. A failed validation leaves the destination empty. If publication was interrupted, inspect the destination. Use a fresh empty volume for any retry. If Hive already requests local recovery, continue to the next step.

3. Set a new owner password through standard input. Keep it out of command arguments, history, logs and environment variables. The old password, sessions, client credentials, enrollment codes and execution credentials cannot authorize the restored copy. The owner identity, company, ticket history and vault identity stay the same. Each restore receives a new installation ID.

```bash
read -rs -p 'New owner password ' owner_password
printf '%s\n' "$owner_password" | "${hive_copy[@]}" run --rm -T --no-deps hive recover-owner
unset owner_password
"${hive_copy[@]}" up -d --wait hive
```

4. Sign in and inspect the restored boards, pending attempts, profiles, named grants, approved destinations, key versions, models and limits. Compare both sides with the report and independent provider records. Resolve uncertain attempts in the owner UI. The report does not replay later business writes. Account for each effect before allowing execution. Use a newer consistent snapshot if later work or a rotated provider version must be retained. Keep Hive paused if the source cannot be isolated or the evidence is incomplete.

5. Stop the restored core for reconciliation. Start only its runner if encrypted keys need verification. Verify the report digest from operator custody. The CLI applies later denials first. Removed grants, retired key versions, changed bindings and invalidated approvals require fresh authorization. Review later changes to tool permissions, prices and model support before re-enabling access. The runner verifies surviving encrypted values locally without provider traffic.

```bash
"${hive_copy[@]}" stop hive
"${hive_copy[@]}" up -d runner
read -r -p 'Trusted report SHA-256 ' report_sha
read -rs -p 'Recovered owner password ' owner_password
printf '%s\n' "$owner_password" | "${hive_copy[@]}" run --rm -T --no-deps -v "$archive:/snapshots:ro" hive \
  reconcile --report "/snapshots/$report" --report-sha256 "$report_sha" \
  --source-isolated --effects-settled --confirm-access
unset owner_password
```

For a company without provider keys, skip `up -d runner`. If the recovery key is missing, wrong or an envelope fails verification, keep provider use blocked. To continue manually after reviewing the evidence, replace `--confirm-access` with `--disable-providers`. This removes destination approvals and disables automated profiles. It leaves saved configuration available for review.

**Permanent loss of the recovery key.** Resume manually first. If every copy is lost, revoke the affected credentials at the provider. In Hive, explicitly revoke each remaining organization and private key. Revocation permanently removes that encrypted value from the live company. Hive releases its recovery fingerprint only after the last active key is revoked. Follow [Enable automation](#enable-automation) with a fresh key pair and recreate both services using the new fingerprint and secret files. The first new provider key saved in Hive pins the new fingerprint. Reapprove destinations, restore grants and save the affected agent profiles before enabling automation. Older snapshots still require their original recovery key.

### Resume one installation

Only after reconciliation succeeds and the original remains isolated, confirm the same report again. A changed review state requires fresh reconciliation.

```bash
read -rs -p 'Recovered owner password ' owner_password
printf '%s\n' "$owner_password" | "${hive_copy[@]}" run --rm -T --no-deps hive resume --report-sha256 "$report_sha"
unset owner_password
"${hive_copy[@]}" up -d --wait
```

Mint fresh MCP credentials for the owner and agents that still need them. Confirm the next action and delivery count before retrying any interrupted work. Keep the original stopped.

**Switching back** requires the same process in reverse. Stop the recovered pair. Export a new `source-report` from that project against the original snapshot and manifest digest. Review every change since the cutoff, including changes after cutover. Point the original project at its own service credential. Start only its runner for verification. Run `reconcile` and then `resume` against the original volume with its owner password and the reverse report's trusted digest. Only then start the original pair. Prior reports cannot authorize the reverse switch.

## Verify the installation

Use Node 24.5 or newer and OpenSSL. Install the web and runner dependencies, install Chromium for Playwright and build the host release binary at `server/target/release/hive`. From the repository root, run `bash tests/self-host/compose-smoke.sh`. This creates a unique local project with synthetic secrets, an HTTPS fixture and no paid provider requests. It checks the browser, API, independent MCP client, container isolation, key reuse, recovery and reverse cutover. When Docker Desktop cannot bind the checkout, the drill alone uses Compose configs and environment-backed synthetic secrets in writable test containers. Keep the production services on a local Linux engine with file mounts.

For independent host proof on Ubuntu 24.04 x86-64, use Node 24.5 or newer, current signed Ubuntu package indexes, `mkfs.ext4`, a built release and installed runner dependencies. Run `bash tests/self-host/two-host-smoke.sh` from the repository root. It extracts distribution QEMU and kernel packages under a private temporary directory without installing system packages. Software emulation boots two guests with distinct disks and boot IDs. They reach a controlled HTTPS service and transfer a Work attachment through Hive. The drill exercises lost contact, revocation and recovery before removing its guest files. No KVM or external provider account is needed.

The separate [trusted Claude drill](../tests/self-host/claude-smoke.sh) requires explicit paid authorization for an exact, clean candidate. Supply `HIVE_TRUSTED_SHA`, a private external `HIVE_CLAUDE_KEY_FILE`, `HIVE_MODEL`, `HIVE_MAX_TURNS=1`, `HIVE_SECONDS` and `HIVE_BUDGET_USD` only in the isolated operator environment. Never run this in PR jobs. A new revision needs new authorization and evidence.

For diagnostics, use a private, new capture directory per service and the same project and profile that ran the command. Review sequence gaps and rotation before relying on missing events. Keep raw logs private. See the [execution and recovery decision](adr/0012-live-runtime.md) for the authority model.

```bash
"${hive_copy[@]}" logs --no-color --no-log-prefix hive | python3 scripts/collect-logs.py "$capture"
python3 scripts/collect-logs.py --read "$capture" | jq -c --arg op "$operation_id" \
  'select(.operationId == $op or .parentOperationId == $op)'
```

For a failed restore, check the `restore` outcome and last validated stage. If `restore-durability-unconfirmed` appears, the database was published but the filesystem did not confirm the directory update. Keep that target offline and repeat the restore in a fresh empty directory. Recheck the independently stored digest, application and schema versions and available space. For a blocked cutover, inspect `unresolved-attempts`, `recovery-key-mismatch` or `later-access-denied`. See [service diagnostics](../server/README.md#diagnose-an-operation) for request correlation.

## Connect a worker

Keep one Hive backend and its [local runner](#enable-automation) running. The local runner makes all provider requests, including requests for remote attempts. To reserve this host for relay work, export `HIVE_LOCAL_CAPACITY=0` before recreating the Hive service with the same project, profile and [TLS override](#remote-access). The default is 4,096 local slots. A compatible remote worker with a free slot takes priority.

1. Forward `/runner/` through the HTTPS proxy. Preserve Host, Origin, Authorization, the `X-Hive-*` and MCP headers, and streaming responses. Allow bodies up to 16 MiB. Keep headers, bodies and credentials out of proxy logs. Use a certificate the worker trusts.
2. In **Settings → Remote runners**, enter a unique machine name and choose **Add runner**. Transfer the one-time credential privately to a file outside the checkout on the worker. Restrict it to the operator with mode `0600`. Hide it in Hive. If you lose the credential, revoke that runner and enroll again.
3. On the worker, use the same Hive release and a separate Compose project. Replace the example origin and file path.

```bash
export HIVE_RUNNER_URL=https://hive.example
export HIVE_RUNNER_FILE="$HOME/.config/hive/runner.key"
export HIVE_RUNNER_CAPACITY=2
export HIVE_RUNNER_PROVIDERS=claude,openai
worker=(docker compose -p hive-worker -f compose.remote.yaml --profile runner)
"${worker[@]}" up -d --build
```

For files and shell access, include `-f compose.tools.yaml` after `-f compose.remote.yaml` in the array. The worker needs outbound HTTPS and no incoming port. Keep the database, recovery key, service credential, provider keys and host directories off this machine. Trust its operator with assigned prompts, ticket content, tool execution and results. Each attempt has separate temporary storage. Publish selected files on the Work ticket to hand them to another worker.

4. Check **Settings → Remote runners** for online status, providers, Files, Shell, capacity and assigned tickets. Use `claude`, `openai` or both, separated by a comma. Capacity accepts 0 through 256 slots and defaults to 1. Hive counts starting, running and cancelling attempts. An agent's Scale limits total concurrent assignments across machines. Reducing Scale allows active work to finish before another claim.
5. To retire a worker, wait for active assignments to finish, revoke it in Settings, then run `"${worker[@]}" down`. If the machine is lost, revoke immediately. This stops new authorizations. A provider may already have received a request, and the worker may retain content already delivered to it.

**Interrupted work.** Workers poll Hive under a 15-second lease. A lost heartbeat, revocation or backend restart invalidates prior assignments. Hive keeps committed ticket changes. For an uncertain attempt, compare **Run history** with provider records and external effects. Enter a reconciliation note and choose **Record resolution**. Select **Retry work** only when another attempt is safe. A reconnect alone cannot retry uncertain work. [Source pause and recovery](#recover-to-an-empty-volume) invalidate worker credentials. Enroll fresh identities only on the active installation after resume.

**Verification.** With Node 24.5 or newer, OpenSSL, the installed runner dependencies and a rebuilt release binary, run [the Docker drill](../tests/self-host/remote-smoke.sh) with `bash tests/self-host/remote-smoke.sh`. On an Ubuntu 24.04 x86-64 host with current signed archive indexes, run `bash tests/self-host/two-host-smoke.sh` for [two disposable Linux guests](../tests/self-host/two-host-smoke.sh). This uses software emulation, temporary guest disks and an ephemeral test certificate. Both drills test a real file handoff, a lost response after commit, a refused provider send after revocation and an explicit retry with direct-manager approval. They use synthetic credentials and a controlled HTTPS provider.

## Isolate agent tools

Files, Web and Shell start off for every agent. Web reads run in the worker. For Files or Shell, add the [tool service](../compose.tools.yaml) to each eligible worker. It requires Linux cgroup v2, Docker BuildKit and a working seccomp policy. After [setting up the local runner](#enable-automation), use the same project and credentials.

```bash
hive_source=(docker compose -f compose.yaml -f compose.runner.yaml -f compose.tools.yaml --profile runner)
"${hive_source[@]}" up -d --build --wait
"${hive_source[@]}" ps tools
```

For a [remote worker](#connect-a-worker), use its worker array with the same tools override. Keep that override on subsequent starts. Wait for a healthy service. If startup fails, check the cgroup limits, scratch mount and jail self-check in the tools logs. Keep the network disabled and the stock Docker security policy in place. Never add privileged mode, host directories, credentials or the Docker socket. The runner reaches the tool service over a private Unix socket.

In **Agents → Tool permissions**, select the agent, grant the minimum access needed and save. Reload to confirm the settings. The owner can use `GET /api/tool-policy` or MCP `tool_policy_read` for the current revision. Use `POST /api/tool-policy` or `tool_policy_write` with a fresh `operationId`, the `expectedRevision`, all five policy fields and exactly one of `agentId`, `ticketKey` or `instance: true`. The installation and ticket settings only limit the agent's grant. A withdrawal restricts the next call. A broader grant takes effect on a new attempt.

| Setting | Choices and limits |
|---|---|
| Files (`files`) | `off`, `read_only` or `read_write`. Use relative paths inside the attempt. Links, traversal and special files are refused. Up to 8 MiB per file and 32 MiB per workspace. |
| Web (`web`, `hosts`) | `off`, `allowlist` or `public_web`. List exact lower-case hosts for the allowlist. All addresses must be public. HTTP(S) GET sends no credentials, follows up to three rechecked redirects and stops after ten seconds. |
| Shell (`shell`, `commands`) | `off`, `allowlisted` or `sandboxed`. Each allowed prefix is an array of literal words, such as `["echo","ready"]`. The UI accepts one command per line. Sandboxed mode also permits `sh -c` with the isolated BusyBox tools. The same file permissions apply. |

Use empty arrays for unused lists. Treat all tool output as untrusted. Text results are limited to 64 KiB. The service serializes file and command operations, runs commands as UID 18001 in a separate jail and restricts system calls. Commands have ten seconds of wall time, eight seconds of CPU time per process, 64 MiB of address space per process and a 16-process limit for the jailed user. The service has one CPU, 384 MiB of memory, 64 process slots and 128 MiB of temporary storage across all attempts. The jail raises its out-of-memory score so memory pressure favors stopping the command.

**Cleanup and recovery.** Each attempt starts with empty scratch space. Publish selected files to the Work ticket before handing it off. The runner releases scratch on exit, and the service expires abandoned workspaces. Cancellation and timeout stop the command's process group. In **Run history → Tool activity**, inspect the call ID, policy, decision, result and exit status. Check `tool.call` and `tool.result` with that ID before retrying uncertain work. A successful tool call does not submit a ticket. To withdraw access, save Off for each affected setting and cancel active work where needed.

Run [the isolated drill](../tests/self-host/tool-smoke.sh) with `bash tests/self-host/tool-smoke.sh`. It tests literal arguments, file permissions, child cleanup, memory pressure and web redirects using a temporary Compose project with a controlled HTTP server on an internal network.
