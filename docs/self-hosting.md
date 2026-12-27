# Run and recover one Hive company

Use Linux with a local Docker Engine, Docker Compose v2.24.4 or newer, Bash and a private host account. Keep the Compose project name stable and use a separate directory for each company.

## Choose how to expose Hive

**Check access before starting or upgrading.** The sample publishes `4183:4183` and standalone `hive serve` now listens on `0.0.0.0:4183`. Anyone who can reach the port can reach the sign-in page, including over public interfaces. Restrict access using Docker publication and firewall rules. Plain HTTP exposes passwords, cookies and bearer tokens to anyone able to observe the traffic. Use HTTPS across untrusted networks.

Open the server address in your browser, for example `http://192.168.1.253:4183`. Use the same base URL for the ticket API and append `/mcp` for bearer MCP. No hostname list or duplicate port setting is needed. Browser writes must come from the same origin. A token client without cookies can omit Origin on bearer endpoints.

For host-only access use `hive serve --listen 127.0.0.1:4183` or save this as `docker-compose.override.yml` beside the sample.

```yaml
services:
  hive-server:
    ports: !override ["127.0.0.1:4183:4183"]
```

To publish a different port instead, use `ports: !override ["8183:4183"]` and open port 8183. Keep `!override` so Compose replaces the original mapping. Check the effective ports with `docker compose config` before starting.

For proxy-only access, join Traefik and the server to a shared Docker network and use `ports: !reset []` in the override. Terminate TLS at Traefik and route the whole site to `http://hive-server:4183`. Preserve Host including any nonstandard port and the browser’s Origin. Have the proxy overwrite X-Forwarded-Proto with `https` for TLS requests so Hive marks session cookies Secure. Keep the backend private. No portal flags or certificates in Hive are needed. See [the networking decision](adr/0019-operator-networking.md).

## Private server and Claude worker

For a **new** Linux x86-64 installation use Docker Engine 28 or newer and a kernel with Landlock. Use a local Linux filesystem that supports Unix ownership, file locks and sockets. Use a release that supports first-boot configuration or [build a local pair](#try-this-checkout). [Existing companies](#existing-and-manual-installations) must keep their original storage layout.

1. Save [docker-compose.yml](../docker-compose.yml) in a new private directory. Hive defaults to `1000:1000`. Check the account that should own the settings before starting.

   - **Running Compose as root** — Keep the defaults if they belong to a trusted operator. Otherwise set `USER_UID` and `USER_GID` in `.env` beside Compose to that operator’s IDs. Hive rejects zero for either ID.
   - **Running Compose as a non-root user** — Check `id -u` and `id -g`. If either differs from 1000, set both `USER_UID` and `USER_GID` in `.env` to those values so you can read and edit the private file. Shell variables take precedence over `.env`.

   Hive uses `./config/` by default. To choose another dedicated folder, set `HIVE_CONFIG_DIR` in `.env` before starting. Keep it separate from the company, worker and cache directories. Hive reads and updates the same host file through `/etc/hive/config.yaml`. Mount the directory so Settings can replace the file atomically.

   To choose your own password, save [config.example.yaml](../config.example.yaml) beside Compose and run these commands once, substituting your chosen directory if needed. Set `portal.secret` to a unique 12–256 byte password in your editor. Keep secrets out of Compose, command arguments and version control.

   ```sh
   umask 077
   mkdir -m 700 config
   cp -n config.example.yaml config/config.yaml
   "${EDITOR:-vi}" config/config.yaml
   ```

2. Start both services. If all three server mounts are empty, Hive creates `config.yaml` in the selected directory. Open the file privately and save `portal.secret` in your password manager.

   ```sh
   docker compose up -d --wait
   ```

3. Open [Hive locally](http://127.0.0.1:4183) or at [your published address](#choose-how-to-expose-hive), enter the portal secret in **Password**, and name your company and manager. Changing the secret and restarting the server signs out all browser sessions. Runner and API credentials remain independent.
4. In **Settings**, enter a provider URL, protocol and key. Choose **Load models** to preview the connection before saving, then select the exact IDs agents may use. You can save without loading models. See [Test a portable provider](#test-a-portable-provider) for URL construction and troubleshooting.
5. Choose the provider, allowed model, thinking level and time and turn limits in the agent profile. A valid binding save enables scheduling unless you explicitly turn it off. Choose Automatic or Manual. Root chat uses this provider directly. Grant a runner in **Tool permissions** for native execution only. When you create a team manager or SME, Hive preselects the eligible runners. Clear any you want to exclude, then confirm the remaining selection once. **Set spending limits upstream.** A fresh instance cannot start any native work until the owner authorizes the runtime. A missing model, changed key or changed destination can disable work until reviewed.

On first boot, Hive prepares empty root-owned directories. It can also accept a root-owned `config.yaml` when all three mounts belong to `0:0`, the company and worker directories are empty and the configuration directory contains only that file. It must be a regular file with one link. Neither the file nor its directory may allow group or public writes. Hive sets the directories to `0700` and the file to `0600`, assigns them to the configured account, then drops privileges before parsing the YAML. A file you prepare as the configured account must already have these private permissions. Hive never searches other directories for settings.

Keep the company database in `data/company/`, configuration and any `registry.key` in the chosen folder, pairing identity and socket in `data/workers/` and the runner’s verified root-owned CLI cache in `data/cli/`. The separate `data/tools/` cache can be repopulated. Use positive decimal IDs below 4294967295 and outside the worker range 20000–20255. Rootless and remapped Docker can translate IDs. Verify ownership with `stat -c '%u:%g %a %n' data/{company,workers} config config/config.yaml`, adjusting the paths for your configuration directory.

Older Compose files that pass neither ID retain 10001:10001 with a newer image. If using this template with those directories, set **both** IDs to 10001 first. An image upgrade alone does not transfer ownership. To change accounts, use a stopped [backup and restore](#move-a-portable-company) with a matching build that supports both owners. Never start an old company with an empty replacement configuration directory.

Check `docker compose logs --no-log-prefix hive-server` for `container.prepare`. A permissions error identifies the directory, expected owner and mode. Check the bind source before changing anything. If settings are missing with existing state, stop both services and restore the matching file. For a company lock error, stop the other process using that directory. Never recursively change ownership of an existing installation.

If the first start stopped after assigning your supplied file but before assigning its directory, Hive refuses the mixed ownership on retry. Stop both services and check the actual bind sources and IDs with `docker compose config`. Only for a known unused installation, verify that the company and worker folders are empty, the configuration directory still belongs to `0:0` and its only entry is your original regular, single-link `config.yaml` with mode `0600` and the configured UID and GID. On a host without ID remapping, finish the directory change as root with `chmod 700 ./config` followed by `chown 1000:1000 ./config`, substituting the actual directory and configured IDs. Retry `docker compose up -d --wait`. Leave the file untouched. If any check fails, keep the installation stopped and investigate before changing ownership.

An interrupted first boot can leave temporary settings, a `.hive-init-*` directory or a worker identity before `data/company/hive.sqlite3` exists. Hive reports `missing-config-with-existing-state` or `missing-database-with-existing-state` because those files alone cannot prove that the installation was empty. Run `docker compose stop` and keep the entire directory private and intact. If you started with an empty folder and know the company was never used, copy only `docker-compose.yml` into a new empty folder with a different name and repeat step 1. Otherwise restore a matching backup before starting. Never delete individual staging files or pairing credentials to force a retry.

Use `docker compose restart` to restart the installed versions, or `docker compose up -d --pull never --wait` to recreate from cached images. The default `up` refreshes both images. Before upgrading, stop work, back up the company and settings, and record both original image digests. Only a manually promoted stable release moves `latest` and `latest-claude`. Pull both images together with `docker compose pull` and check both digests against the same completed stable release before starting with `--pull never`. If either tag is missing or the pair differs, [pin the server and Claude digests](#move-a-portable-company) from that release. Use an isolated backup restore for rollback.

Hive writes canonical YAML and can discard comments. Stop the server before editing the file yourself. The whole configuration directory must be writable for atomic replacement. Protect its contents and backups like passwords. Only the server receives this directory and the SQLite directory. A provider entry has `name`, `protocol` (`messages` or `responses`), `base_url`, `api_key`, optional `auth` (`bearer` or `x-api-key`) and `allowed_models`. An empty list permits no models. Set `logging.level` to error, warn, info, debug or trace.

Rename a provider in **Settings** to keep its connection ID, discovered models and agent bindings. Changing the name directly in YAML removes the old connection and creates a new one. **Remove provider** deletes the YAML entry and disables its agent bindings. A provider disabled during recovery stays disabled even if its key changes. To restore access, remove it in Settings, add it again with the reviewed destination and key, then select models and enable each agent explicitly.

If a save is unconfirmed, keep the tab open. Check the configuration directory permissions and free space, then choose **Cancel if uncommitted**. Hive confirms the change if the new file was published or cancels it if the original file is still present. If neither version matches, restore the intended file before trying again.

The runner downloads Claude Code 2.1.347 and verifies the signed manifest on first start. It rechecks the cached binary without downloading on restart. Check **Settings** for Local Claude to come online after server health passes. Keep the worker directory across restarts. If pairing is lost, revoke **Local Claude**, choose **Replace local pairing** and restart the worker. Inspect `docker compose logs --no-log-prefix hive-runner` for isolation and verification failures. For `claude-download-failed`, check network access and availability of the pinned release. For `claude-integrity-failed`, check the signed files and cache permissions. A damaged cache requires a clean CLI directory. Preserve the worker link and company data. Review [Claude Code terms](https://code.claude.com/docs/en/legal-and-compliance).

For another machine issue its own runner key in the portal, save it once in a protected file and configure the worker with `HIVE_RUNNER_NAME` matching its registration, `HIVE_RUNNER_FILE` pointing to that file and `HIVE_RUNNER_URL` containing a trusted HTTPS origin. Use the same build. To keep the local worker and add remote runners, append `--public-origin https://hive.example.org` to the server command, keeping `--container` and substituting your HTTPS origin. Use a TLS reverse proxy preserving the Host header for `/runner/`, `/v1/messages` and `/v1/responses`. Hive also marks portal cookies Secure on that configured authority. MCP and API clients retain separate bearer credentials.

### Talk to Root

On the current Compose installation or when serving with `--config`, open **Agents**, select the root manager and save an enabled direct provider and model under **Provider settings**. Set time and turn limits high enough for tool calls and the final reply. Root chat runs on the server. For external work, add a team, configure its manager and authorize a runner. A manager in Manual mode waits for you to start work.

Open **Root chat**. Ask “Have Finance review overdue invoices.” A follow-up like “Do that on the first Monday of every month at 9 AM” uses the same conversation. You can also specify a time zone, who should review the result, and when to close quietly. If you leave out the team, Root chooses a manager each time. For minute or hour intervals, Hive counts from the time Root creates the schedule. You cannot specify a separate start time for these intervals. You can keep talking while teams work. Use **Load earlier messages** to read older turns and **Load earlier runs** in a schedule’s history to see past results.

1. Check the task, team, time zone, next run and any quoted condition for quiet closure. Root asks about ambiguous timing. Choose **Summary** or **Approval request**, then **Confirm schedule**. To skip confirmation for clear requests, enable **Automatically activate clear schedules from chat** in **Settings**.
2. In **Schedules**, edit the task, pause or resume it, or open **Run history**. When changing the instructions, include a complete sentence for any quiet-close condition you want to keep. Removing that permission restores normal delivery on future runs. Hive supports one-time tasks, minute and hour intervals, daily, weekly, alternate weeks, and monthly by date or weekday position, including last Friday. Use **Start date** to choose which week begins an alternate-week schedule. Business-day and holiday rules are outside this version.
3. Root reviews each completed ticket. Open the ticket for the handoffs and evidence. If you requested approval, use **Start review**, then **Approve** or **Request changes** in chat. Quiet results leave a reason in run history. Inspect failed runs there too. If recovery returns a task to preview, you can still read its history before and after cancelling the preview.

**Submitted files go to Root’s configured provider on request.** The provider sees the names, IDs, sizes and digests of the files submitted for that revision. During review, Root can read up to 32 KiB at a time to check the result. Include only files you can share with that provider. For a format that needs a separate application, include a readable export. Root can return the ticket to the manager for more evidence.

If the provider is unavailable during a review or clarification, restore or change Root’s provider and use **Retry** on the affected ticket in chat. That action stays with hosted Root. Later occurrences of the same task are skipped while the ticket remains open.

If you edit or pause a task while a run is queued, Hive skips that run and records why in **Run history**. The next scheduled run uses the saved changes. Tickets Root has already created keep their original instructions, team and delivery choice. You can pause a one-time task until Root creates its ticket. If the time has passed, choose a future time before resuming.

If you lose the connection while sending a request, use **Retry** in the same browser tab. Hive uses the original operation ID, including after a reload when session storage is available. If Hive warns that recovery storage is unavailable, keep the tab open and retry before reloading.

The server must be running when work is due. Missed and overlapping occurrences are skipped, including while an earlier ticket awaits approval. A skipped month has no run on a missing date such as February 31. A clock change skips nonexistent local times and runs a repeated local time once. The browser can stay closed.

**Before upgrading**, [take a backup](#take-a-live-backup) and keep your settings separately. Schema 16 starts the chat empty and removes standalone legacy owner-to-Root conversations on portable installations. This includes unclaimed requests, idle owner follow-ups and submissions awaiting owner review. Save anything you still need from those conversations before upgrading. Retrying a retired request from an old browser tab cannot recreate it.

Hive keeps work in progress. For example, if you asked Root to include tax in an estimate and an external Root agent saved progress on that follow-up, the ticket stays. If the last progress update came before Root sent the estimate and the follow-up is still idle, Hive retires the conversation.

If you selected **Start** on an unclaimed standalone request or blocked execution on it, the upgrade removes that choice with the request. If a runner claimed a ticket and timed out before replying, the ticket stays available for **Retry**. Hive also keeps delegated and linked tickets, open workflow blockers and clarifications, pending retries and unresolved execution, with their history and ticket numbers. Use an isolated directory when [checking a restore](#recover-to-an-empty-volume). Relay-only installations keep their board and ticket workflow. See [ADR 0021](adr/0021-hosted-root.md).

### Authorize personal Codex

Use the current Compose installation with a portal password. In **Settings → Personal Codex access**, copy the Hive MCP URL. For the default local installation add this entry to your Codex configuration, usually `~/.codex/config.toml`.

```toml
[mcp_servers.hive]
url = "http://localhost:4183/mcp"
```

Run `codex mcp login hive`. In the browser, check that you started this login, verify the Hive address and local return address, enter the portal password and choose **Authorize Codex**. Run `identity` through the connection to check the company. To withdraw this authorization use **Revoke Codex access** in Settings.

**Upgrade notice.** Existing personal Codex grants and owner bearer connections automatically gain setup authority. No new login is needed. Review these clients before upgrading and revoke unused access. Owners can manage providers, change scripts, assign stored secrets and approve runners. A script can disclose any secret delivered to it. Only managed attempts can invoke external tools.

Hive accepts HTTP OAuth issuer URLs only with loopback names or addresses. Setting `--public-origin` disables HTTP loopback OAuth for both personal Codex and external MCP sign-in. Hive checks the requested authority. A remote client can supply a loopback Host header, so this check cannot establish that the connection is local. For local HTTP OAuth, [restrict publication to loopback](#choose-how-to-expose-hive) or use an equivalent firewall rule. Use the same host spelling throughout login.

For local OAuth on a remapped port, save this as `docker-compose.override.yml` beside the sample and use `http://localhost:4184/mcp`. Set the issuer port in the server container’s environment. An entry in Compose’s `.env` alone does not set it in the container. Ordinary portal and bearer access only need the port mapping.

```yaml
services:
  hive-server:
    ports: !override ["127.0.0.1:4184:4183"]
    environment:
      HIVE_COMPOSE_PORT: "4184"
```

Remote personal Codex authorization requires HTTPS and the exact `--public-origin`. The proxy must preserve Host and serve the portal, `/api/`, `/mcp`, `/.well-known/` and `/oauth/` on that origin. Keep credentials, query strings, headers and bodies out of access logs. Codex receives the browser redirect on a temporary loopback port on the client machine.

### Configure the company through owner MCP

The portable host exposes 50 owner tools. Relay installations expose 42. The eight portable tools cover the external registry, environments and provider management. Review the [authority and recovery decision](adr/0020-owner-mcp-setup.md) before giving a client owner access.

1. Use the portal to issue login credentials and runner keys, enter environment secrets and authenticate external connections. Configure a remote worker with the registered name, server URL and private credential file. A paired worker needs no new key. Use `runner_inventory` for its health and epoch, and `tool_policy_write` for per-agent approval.
2. In **Providers → Share a provider key with owner MCP**, review the entire base URL including any prefix, protocol and authentication header. Prefer HTTPS. Anyone who can observe an HTTP connection can read the key. Keep credentials out of the URL. Hive rejects a shared destination containing the supplied key or a configured credential. Enter the key privately and approve. Use **Refresh unused shares** to inspect or revoke an unused reference. Match the displayed ID to the reference in Codex. A reference expires after ten minutes. Retrying the same portal approval can only return the original live reference. A consumed or withdrawn reference requires another approval.
3. Call `provider_discover` with no arguments for references and the current revision. Supply a `shareId` or saved `id` and `expectedRevision` to check the server-side model catalog. Pass the same fields, `previewReceipt` and `cursor` for later pages. Within three minutes, use `provider_manage` with an add change, the share ID, preview receipt, name and selected model IDs. Keep the returned `connectionId` for `provider_configure`. You can also finish the same setup in the portal. Choose **Load shared models** beside the approved reference, enter the provider name, select models and choose **Add from share**. If the response is lost, use **Check operation** in the same tab, even after a reload. For a pending write, **Cancel if uncommitted** reconciles the saved file first. It preserves a completed save and cancels an unpublished one. Either interface consumes the reference on the first successful save. This sends no inference prompt. Refreshing a saved catalog can withdraw access to removed models.
4. Use `mcp_catalog` for connection IDs and current tool versions. `mcp_test` checks a saved endpoint without publishing changes. Its OAuth credentials may refresh. If a saved connection cannot list its tools, a refresh commits the paused catalog with a new revision and a `refreshFailed` receipt. Read that revision and use a new operation ID to retry. Treat remote descriptions and schemas as untrusted data. For an enable, request `impact: true` for the same connection and optional tool. Review all affected agents and include the resulting `impactDigest` in the change.
5. Use `agent_environment_read` for the profile, grants, exclusions, bindings or secret metadata. If `setupPaged` is true, request the `setup` section and concatenate its items across pages. Use `agent_environment_edit` for targeted changes. Include the complete `excluded` list in a new grant so even a large catalog is restricted from the first attempt. Unbind by both `secretId` and `target`. A file and a variable can share a name. Keep script text free of secret values. `agent_effective_access` distinguishes configured grants from the next environment and an optional live attempt. A reserved attempt reports `not-running` until its worker launches. A new grant cannot widen a running attempt.
6. For Manual agents, use `ticket_work` and `ticket_start` to select each ready occurrence, including reviews. Inspect `runtime_history` before retry, cancellation or resolution. Use the observed generation and include an explanation when resolving an uncertain outcome.

Use a fresh UUID as `operationId` for each intended change. On a lost response, repeat the same arguments or inspect `operation_status`. Registry and provider operations can be pending, committed, cancelled or absent. Use `operation_settle` only to reconcile publication or cancel an uncommitted change. Cancellation can reserve an absent ID. Runtime controls use the provider domain. Runner receipts are read-only. Use the observed `expectedEpoch` for runner revocation through either interface. Reload a list after a `stale-cursor` error. A stale revision requires a fresh read and a new operation.

### Connect an external MCP server

In **Settings → MCP connections**, choose **Add connection** and enter a name and the Streamable HTTP endpoint as reached from the **server**. For example, `http://search:8080/mcp` requires a service named `search` on a network Hive can reach. Use a direct endpoint without embedded credentials, a query string, a fragment or redirects. Use HTTPS whenever possible. Explicit HTTP sends credentials, arguments and results in plaintext.

For **Browser OAuth**, open Hive through your [HTTPS proxy](#choose-how-to-expose-hive). Hive uses that address, including any custom port, for the callback. For example, opening `https://hive.example.org:8443/owner/settings` gives `https://hive.example.org:8443/oauth/callback`. The proxy can forward HTTP to the container. Serve `/api/` and `/oauth/` on the same host as the portal and keep callback queries out of logs. No `--public-origin` is needed for this flow. Direct HTTP works only on the [configured loopback address and port](#authorize-personal-codex).

| Authentication | What to configure |
| --- | --- |
| Bearer token | Paste the token value without a `Bearer ` prefix. HTTP and HTTPS are supported. |
| Custom headers | Enter each distinct header and value, for example `X-API-Key`. Use HTTP only on a trusted network. Hive reserves protocol and routing headers. |
| Browser OAuth | Use an HTTPS service. Leave client fields empty if registration is advertised. Otherwise register the exact **OAuth callback URL** displayed by Hive, such as `https://hive.example.org/oauth/callback`, and enter the issued client ID. Choose **Review destinations**, check the issuer and token URL against the service’s documentation, then select **Approve these OAuth destinations** before entering an optional client secret. Choose **Sign in**, allow the popup and approve the requested scopes. Agents share that external account. |
| OAuth client credentials | Supply the HTTPS MCP URL, HTTPS token URL, client ID, client secret and any required space-separated scopes. |

1. Choose **Test connection** to preview the catalog, then **Save connection**. First discovery enables all tools. No agent receives the connection until you assign it. Disable any unsuitable tools before assigning agents.
2. Open an agent’s **Agent environment**, select the connection, clear any additional tools to exclude and choose **Save environment**. Globally blocked tools stay grey. Hover, focus or tap the lock to see **Globally disabled**. A saved exclusion survives global changes.
3. Use **Refresh tools** after a server change. Unchanged tools keep their settings. New, changed and returning tools start disabled. Before enabling one, review which connected agents will inherit it on their next attempt. If the preview becomes stale, refresh the registry and check it again. Editing the destination requires fresh credentials and tool review.
4. If any page fails, calls and searches pause for that connection. The last complete list remains visible. Check the URL, credentials, service health, catalog size and tool input schemas, then choose **Retry**. Hive validates schemas during discovery. Unsupported regular expressions such as look-around prevent publication of the entire catalog. Discovery allows 20 seconds, up to 4,096 tools and 4 MiB of definitions. For a lost save response choose **Check operation** before submitting again. Hive retains the operation ID and expected revision in the tab without retaining the secret form.

A managed attempt uses `search_tools` with an empty query to page through permitted tools, or a search term to narrow them. It passes the returned ID and arguments to `call_tool`. Those two tools count toward the 64 direct tools alongside the normal Hive tools. Hive keeps external credentials on the server. If a service echoes a credential, Hive rejects the catalog or withholds the call result. A confirmed call may still have taken effect. Inspect the service and rotate the exposed credential before retrying.

If a write loses its reply, the agent can check the receipt in the same attempt by repeating the exact call with the same operation ID. Hive returns the status without resending it. Hive directs the agent to use its own read access to verify what happened. For example, fetch the branch and look up an existing pull request before pushing or creating another one. If the result is unclear, the agent should report that on the ticket and avoid repeating the write. A manager needs their own access to investigate.

**Run history** keeps the original receipt even if a later lookup confirms the effect. A saved ticket response stands. A new message can start another turn with a warning about earlier calls that lacked a confirmed response. This guidance cannot prevent a duplicate command issued through a CLI or a new operation ID. If the attempt was interrupted before committing a ticket action, follow the [interrupted work steps](#interrupted-work) in Run history.

### Set up an agent environment

Under **Settings → Environment secrets**, add a named string or upload a file. Hive encrypts the value and displays metadata after saving. In **Agent environment** select **Add binding**, choose the secret and enter an environment variable or a file path. Use a relative path for the workspace or `~/` for the temporary home. Keep secret values out of the setup script, which is visible in the profile and stored with the company.

For GitHub, select **GitHub CLI** and bind a fine-grained personal access token as `GH_TOKEN`. Git is included. Use HTTPS repository URLs. Set the commit author in setup if needed. See [token permissions, Git configuration and installer troubleshooting](../installers/README.md). A separately granted token can authorize an action blocked through MCP.

Every runner you authorize for this agent, now or later, can receive its bindings. Enrollment alone grants nothing. Setup and the CLI can read them and use the network. To withdraw access, revoke the binding or runner, review active work and rotate any delivered credential at its source.

The first attempt that selects an installer downloads and verifies its packages on that worker. Allow download time in the attempt limit. Only verified tools are reused. Separate workers need a dedicated cache mounted at `/var/lib/hive-tools` as described in the [installer guide](../installers/README.md#what-persists).

The optional setup script runs in Bash before CLI launch in a fresh workspace and home. Standard input is empty. Hive removes the private script file before starting the CLI. Files created by setup remain available for that attempt. Shell exports stay in setup. Hive stops local processes and removes temporary files afterward.

Setup fails if the script exits with an error, times out, or is interrupted by cancellation or runner shutdown. Before retrying, check whether the script made remote changes and use **Record resolution** in Run history. Cancelling before setup starts or after it succeeds does not by itself require this step. Neither does a later CLI failure. Write setup scripts so repeating them is safe. Local cleanup cannot undo remote changes.

### Test a portable provider

- Use HTTPS. Portable `--config` accepts `http://` only when you enter it explicitly. **HTTP sends keys, prompts and responses in cleartext.** Use it only on a network you trust. Hive does not follow redirects or fall back to HTTP. The existing relay, public Hive origin and remote worker enrollment are unchanged.
- Check the displayed GET URL. Messages appends `/v1/models` for discovery and `/v1/messages` for inference; it defaults to `x-api-key`. Responses appends `/models` and `/responses`; it defaults to bearer authentication. For example, a Responses base of `https://gateway.example/team/v1` lists at `/team/v1/models`. Hive preserves the prefix you enter, including a repeated `/v1`. You can choose either authentication header. Use an exact model ID accepted by your provider, including a gateway alias such as `opc`. Hive does not translate protocols or rewrite model IDs.
- Enter a fresh key when you change the URL or protocol. The server makes the request, so a loopback URL inside Compose points to the Hive server container, not your laptop or another container. Use a name or address the server can reach.
- **Load models** previews a new or changed connection without saving it, changing agent permissions or sending a completion. On an unchanged saved connection, it refreshes the saved catalog and may update model eligibility. Select IDs explicitly and review unavailable selections before saving.
- A successful empty list means the endpoint responded but supplied no models. On a 405, verify the displayed GET URL, path prefix and protocol. On an authentication error, check the key and header. On a stale settings error, reload before retrying.

In **Agents → Overview → Provider settings**, choose a saved provider and an allowed model. For any agent, including the root manager, **Thinking level** offers the full list for that provider. Model information is advisory. Changing providers resets the choice to **Provider default**, which leaves the decision to the provider or CLI.

| Protocol | Explicit choices |
| --- | --- |
| Claude Messages | Low, Medium, High, Extra high, Max |
| OpenAI Responses | None, Minimal, Low, Medium, High, Extra high |

Choose **Test** to send `Hi` before saving. Hive uses the selected model, level and saved credentials. The request may cost money. It has a 15-second provider timeout and a 1,024-token output limit. A text reply confirms the provider answered the request. The provider can still ignore the requested level. A test runs without tools, creates no ticket, and leaves settings unchanged. You can save even after a failed test. A timeout can still incur a charge.

For mismatched model lists, filter a private [diagnostic capture](../scripts/collect-logs.py) by operation ID. Compare the recorded preview or refresh mode, safe target, status and ordered model parts. Check the retained sequence and `incompleteModelCaptures` in the collector's `--read` summary before relying on missing events. Use a new owner-only directory for each capture. Keep logs and settings private.

### Try this checkout

From the repository root, build both images from the same source. Use an empty private directory and a free loopback port. This example uses 4184 so a test on 4183 can keep running. Use a separate browser profile because cookies can span ports.

```bash
set -e
revision="$(git rev-parse HEAD)-$(date +%s)"
for target in server claude; do
  docker buildx build --load --target "$target" --build-arg "HIVE_BUILD_REVISION=$revision" -t "hive-local-$revision:$target" .
done
install_dir=$(mktemp -d "$HOME/hive-local.XXXXXXXX")
cp docker-compose.yml config.example.yaml "$install_dir/"
cd "$install_dir"
if [ "$(id -u)" -ne 0 ]; then
  printf 'USER_UID=%s\nUSER_GID=%s\n' "$(id -u)" "$(id -g)" > .env
fi
cat > docker-compose.override.yml <<EOF
services:
  hive-server:
    image: hive-local-$revision:server
    pull_policy: never
    ports: !override ["127.0.0.1:4184:4183"]
  hive-runner:
    image: hive-local-$revision:claude
    pull_policy: never
EOF
pwd
docker compose config
```

Optionally create the [private configuration](#private-server-and-claude-worker) now. Run `docker compose up -d --pull never --wait` in the printed directory and open [the test instance](http://127.0.0.1:4184). Use `docker compose stop` there before editing YAML, then `docker compose start`. After password rotation, sign in again. A provider is optional for company setup and the first ticket.

### Move a portable company

**Upgrading from schema 12.** Drain work and keep a stopped backup with the original image pair and configuration. Upgrade the server and workers together and add the `./data/tools:/var/lib/hive-tools` worker mount from [Compose](../docker-compose.yml). Startup applies [schema 13](../server/migrations/0013_agent_registry.sql) for the registry and [schema 14](../server/migrations/0014_oauth.sql) for OAuth. Existing agents start without registry grants or setup. To roll back, restore the prior backup with its matching version in isolation. Never open upgraded state with an older binary.

**Protect the registry key.** Hive creates `registry.key` beside `config.yaml` when it first needs encryption. The SQLite snapshot excludes both files. Protect the matching key separately from the database as carefully as the provider configuration. Use a private regular file owned by the server account with mode 0600. A missing or mismatched key blocks decryption. Restore the original file from protected storage. A new key cannot unlock old values.

For backup and recovery, pin the actual installed image digests from one complete release in a private copy of the deployment file on both hosts. Replace the two image references with `ghcr.io/markhuangai/hive-server@sha256:…` and `ghcr.io/markhuangai/hive-runner@sha256:…` using the server and Claude digests respectively. Set the shared `pull_policy` to `never` once those images are cached. The static file ignores `HIVE_RELEASE`.

Copying only `config.yaml` starts a new company. To keep an existing company, use the same matched release on both hosts. Use the original Compose project on the source and a fresh project, empty data directory and new worker directories on the target. Keep the source stopped once you take its final report. Never run both companies at once.

These steps apply to an installation created with the two-service Compose file. A standalone portable database has no local runner registration. Keep running it with standalone `hive serve --config` and separately enrolled runners. If startup reports `standalone-store-requires-standalone-server`, return to that setup.

1. On the source, finish active work. Save a private record of the agent setup, bindings, grants and exclusions you will need to review. Stop both services. Save the configuration with the snapshot in a new private archive. The SQLite backup excludes YAML. Use Bash and jq. Run all commands with the same Compose files and environment as the installed server. The source commands read the directory bound to `/etc/hive` from the resolved Compose configuration. Confirm that it matches the stopped installation before proceeding. Run the source commands as the server account or as root. When run as root, the commands give the server account access to the new backup directories. Protect the key copy independently from the archive.

   ```bash
   set -eo pipefail
   umask 077
   docker compose stop hive-runner hive-server
   source_config=$(docker compose config --format json |
     jq -er '.services["hive-server"].volumes[]
       | select(.target == "/etc/hive" and .type == "bind")
       | .source | select(startswith("/"))')
   mkdir -m 700 archive key-backup
   cp -p "$source_config/config.yaml" archive/config.yaml
   if test -f "$source_config/registry.key"; then
     cp -p "$source_config/registry.key" key-backup/registry.key
   fi
   if [ "$(id -u)" = 0 ]; then
     chown --reference="$source_config/config.yaml" archive key-backup
   fi
   source_hive=(docker compose run --rm -T --no-deps
     -v "$PWD/archive:/snapshots" hive-server --config /etc/hive/config.yaml)
   "${source_hive[@]}" backup --output /snapshots/company
   ```

2. Record the printed `manifestSha256` separately. With the source still isolated, prepare to export the report and retain its `reportSha256` separately too. The report pauses the source and invalidates access. For a previous snapshot use its original YAML and matching registry key for the target and the current files for the source. A recovery pause clears agent environment profiles and OAuth grants on the paused installation, disables connections, marks catalogs stale and marks admitted external calls uncertain.

   ```bash
   read -r -p 'Manifest SHA-256 ' manifest
   "${source_hive[@]}" source-report --input /snapshots/company \
     --manifest-sha256 "$manifest" --output /snapshots/source.json
   ```

   If the command stops with `pending-local-pairing`, start the source server with its original worker directory to finish pairing, then stop it and retry the report.

   Check `externalCalls` against the upstream service even for completed attempts. The target restores history as of the backup. Keep the source report for later receipts and verify those effects before confirming `--effects-settled`. Use a newer backup if the target needs the later history and warnings.

   Review the report for changes after the backup and check the effects of interrupted work. If necessary, start only the paused source server, resolve uncertain attempts in the portal, stop it and export a fresh report under a new name. Use the newest report and digest. Transfer the protected archive over a private channel, preserving ownership and permissions. Transfer the private `key-backup/` directory separately. Transfer the trusted digests independently.

3. In a new target directory without an existing override file, place `docker-compose.yml` and the transferred `archive/` and `key-backup/` directories. Use the same pinned image pair and a unique project name. Run the target commands as the non-root destination account with Docker access. Export `USER_UID=$(id -u)` and `USER_GID=$(id -g)` before restore and keep those values for subsequent starts. Use the default target directory or substitute the chosen `HIVE_CONFIG_DIR` for `config` throughout the target commands. If changing owners, preserve the original archive untouched. In the new private target directory, make a separate copy with `sudo cp -a /path/to/source/archive ./archive` and assign only that fresh copy to the destination with `sudo chown -R "$(id -u):$(id -g)" ./archive`. Repeat for `key-backup/` if the key belongs to another user. Keep both directories private (0700). Change only `portal.secret` in the target configuration to a new single-line value. Never edit the archived copy.

   ```bash
   set -eo pipefail
   umask 077
   export COMPOSE_PROJECT_NAME=hive-recovered
   mkdir -m 700 data config data/company
   cp -p archive/config.yaml config/config.yaml
   if test -f key-backup/registry.key; then
     cp -p key-backup/registry.key config/registry.key
   fi
   chmod 600 config/config.yaml
   "${EDITOR:-vi}" config/config.yaml
   # Keep the recovered server private during review and subsequent restarts.
   printf '%s\n' 'services:' '  hive-server:' '    ports: !override ["127.0.0.1:4183:4183"]' > docker-compose.override.yml
   target=(docker compose -f docker-compose.yml -f docker-compose.override.yml)
   "${target[@]}" config --format json | jq -e '
     .services["hive-server"].ports | length == 1 and
     .[0].host_ip == "127.0.0.1" and .[0].published == "4183" and .[0].target == 4183'
   target_hive=("${target[@]}" run --rm -T --no-deps
     -v "$PWD/archive:/snapshots:ro" hive-server --config /etc/hive/config.yaml)
   read -r -p 'Trusted manifest SHA-256 ' manifest
   read -r -p 'Trusted report SHA-256 ' report
   "${target_hive[@]}" restore --input /snapshots/company --manifest-sha256 "$manifest"
   read -rs -p 'New target portal secret ' portal_secret
   printf '%s\n' "$portal_secret" | "${target_hive[@]}" recover-owner
   ```

4. Confirm that the source is isolated and all outstanding effects have been reviewed before running these commands. Leave the target paused if either condition is uncertain. A changed or removed source destination stays disabled. For a configuration mismatch, restore the matching provider settings or explicitly replace `--confirm-access` with `--disable-providers` to continue with provider access disabled.

   ```bash
   printf '%s\n' "$portal_secret" | "${target_hive[@]}" reconcile \
     --report /snapshots/source.json --report-sha256 "$report" \
     --source-isolated --effects-settled --confirm-access
   printf '%s\n' "$portal_secret" | "${target_hive[@]}" resume --report-sha256 "$report"
   unset portal_secret
   "${target[@]}" up -d --wait hive-server
   ```

5. On your laptop, run `ssh -N -L 127.0.0.1:4183:127.0.0.1:4183 user@target` with the destination account and host. Sign in at `http://127.0.0.1:4183`. Check the company and ticket history. Under **Settings**, choose **Replace local pairing** for the revoked local worker. Run `"${target[@]}" up -d hive-runner` in the same target shell. Keep both Compose files in use until you deliberately change publication. Reissue any needed agent, MCP and additional runner credentials. Keep the source offline.

6. Before enabling automation, reconcile external calls and later permission changes. If you turned off automatic scheduling after the backup, it stays off. Hive keeps later cancellations and returns tasks you paused or edited to preview. Check the restored instructions and timing before confirming any of these tasks. Hive revokes restored secrets that changed after the snapshot. If a connection’s credentials or tool permissions changed, edit the restored connection to supply fresh credentials and review its disabled tools. Rotate withdrawn credentials at the upstream service. Repeat personal Codex login and external OAuth sign-in as needed. Review credentials and destinations, retry discovery, check each tool and explicitly re-enable reviewed connections. Recreate agent grants, exclusions, secret bindings, installers and setup. Review runner approvals and provider access before allowing new work.

   Check Root chat for requests that were pending or had failed when you took the backup. If Root acted on one of them later, Hive explains why it skipped that request and removes its **Retry** option. If a tab retries a request the original installation accepted after the backup, Hive warns you and clears the retry. The restored company has no copy of a ticket or schedule created after the backup. Verify what the team already did before sending a fresh request.

   Hive can still confirm a request whose receipt is in the backup. If an old tab says a request came from a different installation, Hive did not apply it. Review the restored conversation and schedule before trying again. For example, if you changed a task from 9 AM to 5 PM after the backup, check the time in **Schedules** and edit it if needed before confirming.

   If a retry no longer matches a failed request, find the request you intended in Root chat and use **Retry** on that message if it still needs attention.

If a provider save is interrupted, restart with the original directory. Hive cancels an unpublished edit or completes a published edit once. A third version blocks settlement. Restore the matching old or new file before restarting. Collect each service's JSON logs separately with [the collector](../scripts/collect-logs.py). Share only sanitized diagnostics. See [the design decision](adr/0015-portable-host.md).

## Existing and manual installations

Older portable installations use `config/config.yaml`, `data/` and named worker and CLI volumes. Keep their existing deployment file (or copy [the previous template](../compat/compose.local.yaml) into the original directory), original project name and matched `HIVE_RELEASE`. Use the original release's recovery guide. Do not place the new sample over an existing deployment.

For manual enrollment, run the following from the checkout root. Set `HIVE_PROJECT` to the **original** project name shown by `docker compose ls -a` or your deployment records. Changing it selects different named volumes. Use absolute paths for host files in the compatibility templates. Never remove existing volumes or orphaned services during a switch.

## Start the company

```bash
hive_source=(docker compose -p "${HIVE_PROJECT:?Set the project name}" -f compat/compose.yaml)
"${hive_source[@]}" up -d --build
"${hive_source[@]}" ps
"${hive_source[@]}" exec hive hive enroll-code
```

Wait for `hive` to report healthy. The probe reads the initialized owner store through the actual HTTP listener. Enter the one-use code privately at [http://127.0.0.1:4183](http://127.0.0.1:4183) within ten minutes. Choose a password of 12 to 256 bytes. Sign in, name the company and name the root manager. The `company` volume holds the SQLite database. Restart with `"${hive_source[@]}" restart hive`. Keep this volume when replacing the container.

The browser, API and Streamable HTTP MCP all use this one port. Mint a credential in Hive, store it in your MCP client's secret store and connect to `http://127.0.0.1:4183/mcp` using bearer authentication. Run `identity` to confirm the company and principal. Use each agent's own credential for its work. See [ticket operations](../server/README.md#work-with-tickets). Manual clients work without a runner.

### Remote access

The compatibility templates still publish only on host loopback. Keep their storage and service names. To expose the manual service, point a local HTTPS proxy at that loopback port or replace the `hive` service’s port mapping. Follow [the same proxy and firewall guidance](#choose-how-to-expose-hive). Existing HTTPS origins remain usable. Keep explicit origins for protocols that require them, including remote workers.

## Native worker prerequisites

Native CLI workers require Linux x86-64, Landlock filesystem rules (ABI 1 or later), a container runtime that permits Landlock, and no-new-privileges. The Hive server, host relay and manual clients work without Landlock. Each worker is one trust domain. Run mutually untrusted jobs on separate hosts. Processes share network access and a 2,048 PID limit. Set CPU and memory limits at deployment.

Before accepting work, the runner checks enforcement as an unprivileged session user. It repeats the restriction before each CLI launch. If the log contains an ERROR for `runner.slot` with `isolation-unavailable`, the worker cannot safely advertise capacity. Check that the host kernel enables Landlock, that the container policy permits its system calls, and that the runner has a private scratch mount. Recreate the worker on a supported host and rerun the [isolation drill](../tests/self-host/session-smoke.sh). Keep no-new-privileges and the default capability limits in place.

Use a fresh private tmpfs at `/scratch`, owned by root with mode `0711`. A `scratch-unverified` error means the supervisor could not prove the mount was safe to reuse. It leaves existing entries untouched and admits no work. Stop the old worker, reconcile interrupted attempts in Hive and recreate the worker with an empty mount. Keep the enrollment file outside scratch.

### Install Claude Code at deployment

Use Bash, curl, GnuPG, gpgv, jq and sha256sum. Run the installer as the deployment operator. Choose a new private output directory outside the checkout each time.

```bash
bash scripts/install-claude.sh 2.1.347 "$HOME/hive-claude-2.1.347"
(cd "$HOME/hive-claude-2.1.347" && sha256sum --check sha256)
export HIVE_CLAUDE_BINARY="$HOME/hive-claude-2.1.347/claude"
export HIVE_CLAUDE_SHA256="$(cut -d' ' -f1 "$HOME/hive-claude-2.1.347/sha256")"
```

Pin an explicit version for repeatable deployments. A valid signature authenticates a build but cannot prove that the download service offered its newest version. For a newer build, pass `latest` and a new directory. The [installer](../scripts/install-claude.sh) resolves it once, verifies the [official signature and checksum](https://code.claude.com/docs/en/setup#binary-integrity-and-code-signing), and records the version and digest. Keep the recorded digest in trusted deployment configuration. The worker refuses a missing or changed executable with `claude-integrity-failed`. Mount only the verified executable read-only at `/usr/local/bin/claude`. Keep the previous pin for rollback. If a CLI fails the startup check, redeploy the tested pin. Review [Anthropic’s terms](https://code.claude.com/docs/en/legal-and-compliance) and use the configured API for billing. Keep personal login directories off workers.

## Enable automation

Worker containers share a 1 GiB scratch volume and 64 MiB temporary volume by default. Set `HIVE_RUNNER_SCRATCH_SIZE` and `HIVE_RUNNER_TMP_SIZE` for the deployed capacity and configure a container memory limit on the host. A full volume can interrupt sibling sessions.

Running automated work sends ticket context to the configured provider and can cost money. Check the [runner terms and installation details](../runners/claude/README.md) first. Start with automation off.

1. Create a fresh private directory outside the checkout and the database volume. Use an operator-only group for the shared service credential. File-based Compose secrets retain host file ownership and permissions on Linux.
2. Generate the RSA key **once**. Save an independent encrypted offline copy of the private key and the public fingerprint. Keep both separate from the company snapshots. Retain the matching key for every snapshot you keep.

```bash
umask 077
export HIVE_SERVICE_GID="$(id -g)"
key_dir="$(mktemp -d "$HOME/.hive-keys.XXXXXXXX")"
export HIVE_RECOVERY_FILE="$key_dir/recovery.pem"
export HIVE_SERVICE_FILE="$key_dir/service"
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out "$HIVE_RECOVERY_FILE"
openssl rand -hex 32 > "$HIVE_SERVICE_FILE"
chmod 0440 "$HIVE_RECOVERY_FILE"
chmod 0440 "$HIVE_SERVICE_FILE"
export HIVE_RECOVERY_KEY_ID="$(openssl pkey -in "$HIVE_RECOVERY_FILE" -pubout -outform DER | sha256sum | cut -d' ' -f1)"
```

3. Save the paths, GID and fingerprint in private host configuration. Only the relay mounts the private key. The server and relay share a service credential and private socket. Set the future enrollment file path and start the host services first.

```bash
export HIVE_RUNNER_FILE="$key_dir/worker"
export HIVE_RUNNER_CAPACITY=2
hive_source=(docker compose -p "${HIVE_PROJECT:?}" -f compat/compose.yaml -f compat/compose.runner.yaml)
"${hive_source[@]}" up -d --build --wait hive relay
```

4. In **Settings → Remote runners**, add a runner. Save its one-time credential privately at `$HIVE_RUNNER_FILE` with mode `0600`. Use one identity for each worker. For Codex run `"${hive_source[@]}" --profile runner up -d --build runner`. For Claude Code first export both `HIVE_CLAUDE_BINARY` and `HIVE_CLAUDE_SHA256` as shown above and append `-f compat/compose.claude.yaml` to the Compose array. For remote-only work, leave the local worker stopped and follow [Connect a worker](#connect-a-worker).
5. Save a named connection, protocol and API key. Check the effective destination, approve it and grant the key to the intended agents. In **Agents**, select the CLI, compatible connection, eligible key, model, effort and limits. Save a price before enabling automation. Use **Tool permissions** on the agent’s **Overview** to revoke individual runners or approve new ones. Later enrollments and replacement pairings need fresh approval. See [native runner authorization](adr/0014-native-runners.md#execution-and-authority). Review native scratch commands, outbound traffic, and ticket restrictions separately from the binding and Start mode.

Native sessions run Bash, file commands and network requests without prompts. In **Session secrets**, bind only required non-provider secrets to one agent and enrolled runner. Hive encrypts them in SQLite and injects approved variables at launch. The agent can send these values elsewhere. Rotate exposed credentials upstream. Revoking access cannot undo prior disclosure. Replace worker grants after enrollment changes.

Stop the worker to suspend its execution. To rotate the host service credential, stop and recreate both host services with a new file. Retain the recovery key for every backup that needs it. If lost, revoke the affected credentials and replace them.

Turn, elapsed time and estimated spend limits bound an attempt. Estimated cost can overshoot. A cancelled or interrupted request may have reached the provider. Check the ticket, durable attempt and provider records before authorizing any retry.

### Choose a model and price

Choose Messages for Claude Code or Responses for Codex. A Responses base of `https://gateway.example/v1` sends inference to `/v1/responses`. A Messages base of `https://gateway.example/team` sends inference to `/team/v1/messages`. Request model discovery using an approved key and agent. Check the saved catalog or enter a gateway alias. Hive sends the exact saved model ID or alias. Choose **Model support** in Settings to declare levels supported by a particular destination. For Claude, **Look up model support** in Agent Detail uses the selected key. These details are advisory. The [thinking levels and Test button](#test-a-portable-provider) work the same way here. Test uses the selected agent’s authorized key and approved HTTPS destination through the relay. You can test before setting a price. Automation still requires a price.

1. Select **Model pricing** beside the connection. Enter the exact model ID or alias that Hive should send.
2. For a catalog estimate, enter the provider ID and model ID from [models.dev](https://models.dev/). Select **Look up price**, check the timestamp and rates, then **Save catalog price**. Repeat to refresh. The host fetches the public catalog without credentials or private model names. Previously saved prices survive a failed refresh.
3. To set a custom price offline or override the catalog, enter input and output USD per million text tokens. Enter zero only for free usage. A blank optional cache or reasoning price uses the ordinary input or output rate. Select **Save custom price**. An override survives a catalog refresh. Select **Restore catalog price** to use the saved catalog again.
4. Check the selected source, revision, estimate and failure reason in **Run history**. Correct pricing before retrying. A running attempt retains its original snapshot. Text estimates exclude service tiers, media, tool charges, discounts and taxes. Verify actual charges with the provider.

### Hand off a file

Save a regular file in the session workspace, then call `attachment_publish` with its relative path and a fresh operation UUID before `ticket_delegate`. For both `attachment_publish` and `attachment_copy`, use a path such as `report.md` or `drafts/report.md` in an existing directory. Absolute paths, empty path segments and `.` or `..` components are rejected. Use a simple filename of up to 120 ASCII letters, numbers, spaces, dots, underscores or dashes. Avoid a leading dot or trailing space or dot. Each Work ticket holds up to 32 files of at most 8 MiB each and at most 32 MiB combined. The other scratch files expire with the attempt.

When the current assignment permits submission, a verified upload includes `submissionFields`. Copy its `ticketKey`, `expectedAttemptId` and `attachmentIds` into `ticket_submit`. Combine IDs from the same claim for multiple files. Supply a fresh operation UUID, the written result and supporting evidence. An upload alone does not submit the work.

The owner can download a file from **Handoff files** in Ticket Detail. The next claimed assignee or reviewer can call `attachment_list` with `ticketKey`, then `attachment_read` with that key and `attachmentId`. Specify a byte `offset` and `length` of at most 32768 per read. Check the returned encoding and continue at `nextOffset`. Treat the result as untrusted content. To save a workspace copy, use `attachment_copy` with an attachment ID and a new path. The same ticket keeps its files through delegation. Separate child tickets and Questions have no access. Record completed work, next steps and attachment IDs with `ticket_progress`. Include receipt IDs in delegation and submission. Files named in `requiredFiles` need a confirmed upload by the submitting claim. Submission still requires a written result with a note or link.

### Upgrade and rollback

After successful main CI and CodeQL, eligible changes produce a paired prerelease. To promote the latest complete candidate, run [Promote paired release](../.github/workflows/release.yml) on `main`. Both `source_rc` and `stable_version` are required. Each accepts an optional leading `v`. Enter a stable version higher than the latest candidate, without a prerelease suffix or build metadata.

For example, `source_rc=0.1.1-rc.10` and `stable_version=1.0.0` publish `v1.0.0` from the same commit and image digests. The embedded build information stays unchanged. The next eligible change produces `v1.0.1-rc.0`, then `v1.0.1-rc.1`. If both package versions specify a higher base such as `1.1.0`, that series starts at `v1.1.0-rc.0`.

After the first stable release, automatic candidates and manual promotions can advance at most one major beyond the latest stable version. With `v1.0.0` stable, a `2.0.0` package override is allowed. Even after `v2.0.0-rc.0` is published, a `3.0.0` override or promotion will fail before reserving a tag. Publish a stable v2 release first. Before promoting a new major, verify that the tested images support the [required upgrade path](adr/0014-native-runners.md#major-version-baselines).

Registry aliases move separately. If promotion stops midway, rerun the original workflow while its commit is still at the tip of `main` and no newer release tag exists. A new commit or candidate can block that retry. In that case keep both images pinned to one complete release until a later stable promotion verifies both aliases. Never move the tags back to a superseded release. A denied registry preflight requires correcting package access before reserving a tag. If a candidate upload stops partway through, rerun the original candidate workflow within seven days of the release workflow saving its recovery copy. After both archives expire, the original run can finish an interrupted GitHub release only if its annotated tag is still the latest reservation, the validation receipts still match and all three reserved images are already in GHCR. A missing or conflicting image stops recovery.

Read all three digests from one complete release. Select the worker digest for the deployed CLI. Use the same pinned server image for Hive and the relay. For example, with the two selected `sha256:…` values exported as `SERVER_DIGEST` and `CODEX_DIGEST`, use the local Compose array above.

```bash
export HIVE_SERVER_IMAGE="ghcr.io/markhuangai/hive-server@${SERVER_DIGEST:?}"
export HIVE_RUNNER_IMAGE="ghcr.io/markhuangai/hive-runner@${CODEX_DIGEST:?}"
"${hive_source[@]}" --profile runner pull
"${hive_source[@]}" --profile runner up -d --no-build --wait
```

Drain assignments, stop all services and retain a stopped backup with the prior images and CLI pin before upgrading. Check the runner revision, protocol, available capacity and CLI version. Schema 9 leaves its upgraded profiles off. Schema 11 does not convert RC.4 workflow toggles or prior launches into native runtime authorization. Explicit old stops and disabled bindings stay off. Review the provider, price and mode on each profile before separately authorizing its enrolled runner. An existing eligible Automatic action can begin after that approval and may use billable inference. Restrictive ticket settings keep blocking independently.

Rollback requires an isolated restore of the prior backup with its matching release. Reconcile later actions before resuming. Never open upgraded state with an older binary. For a previous schema, restore with the original release before upgrading. [Major baselines](adr/0014-native-runners.md#major-version-baselines) support one major step at a time.

## Take a live backup

These examples use one host and a dedicated named archive volume. Keep a separate protected off-host copy. For core-only operation, define `hive_source=(docker compose -p "${HIVE_PROJECT:?}" -f compat/compose.yaml)`. With the runner enabled, keep the array from the previous section.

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

Run only one Hive server per company. Keep the original server and its runner offline while restoring the company.

The website shows the chat and tickets saved in the restored SQLite database. Check pending Root reviews and clarifications before enabling automation. Root can act on them again if the backup predates a decision. Use a newer backup if you need to keep that decision.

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

The report lists changes after the snapshot, attempt and claim IDs, receipts, provider events, key versions, grants and destination approvals. Each `externalCalls` entry contains the operation ID, attempt ID, connection ID and status, in that order. Check uncertain calls even for completed attempts against the ticket and remote service before confirming `--effects-settled`. If attempts remain uncertain, start only the paused source core, sign in and record the outcome of each attempt after checking its effects. Stop the core and produce a new report with a fresh filename. Use the newest trusted digest.

2. Select an unused Compose project and build the matching release. Use a fresh service credential for the replacement. When enabling the runner, keep the original recovery key and verify its public fingerprint against the trusted record. For a core-only recovery skip the four runner setup commands between the array definition and the build.

```bash
hive_copy=(docker compose -p hive-recovered -f compat/compose.yaml)
# With a runner, keep the old service file path available for a later switch-back.
export HIVE_SERVICE_FILE="$(mktemp "$key_dir/service-recovered.XXXXXXXX")"
openssl rand -hex 32 > "$HIVE_SERVICE_FILE"
chmod 0440 "$HIVE_SERVICE_FILE"
hive_copy+=(-f compat/compose.runner.yaml)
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

5. Stop the restored core for reconciliation. Start only its relay if encrypted keys need verification. Verify the report digest from operator custody. The CLI applies later denials first. Removed grants, retired key versions, changed bindings and invalidated approvals require fresh authorization. Review later restrictions, later switches to Manual, prices and model support before re-enabling access. Unconsumed Starts and old runtime credentials do not carry over a recovery pause. The runner verifies surviving encrypted values locally without provider traffic.

```bash
"${hive_copy[@]}" stop hive
"${hive_copy[@]}" up -d relay
read -r -p 'Trusted report SHA-256 ' report_sha
read -rs -p 'Recovered owner password ' owner_password
printf '%s\n' "$owner_password" | "${hive_copy[@]}" run --rm -T --no-deps -v "$archive:/snapshots:ro" hive \
  reconcile --report "/snapshots/$report" --report-sha256 "$report_sha" \
  --source-isolated --effects-settled --confirm-access
unset owner_password
```

For a company without provider keys or session secrets, skip `up -d relay`. If the recovery key is missing, wrong or an envelope fails verification, keep provider use blocked. To continue manually after reviewing the evidence, replace `--confirm-access` with `--disable-providers`. This permanently revokes all session secrets and removes their grants, removes destination approvals and disables automated profiles. It leaves saved configuration available for review.

**Permanent loss of the recovery key.** Resume manually first. If every copy is lost, revoke the affected credentials at the provider. In Hive, explicitly revoke each remaining organization key, private key and session secret. Revocation permanently removes that encrypted value from the live company. Hive releases its recovery fingerprint only after the last active key is revoked. Follow [Enable automation](#enable-automation) with a fresh key pair and recreate both services using the new fingerprint and secret files. The first new provider key saved in Hive pins the new fingerprint. Reapprove destinations, restore grants and save the affected agent profiles before enabling automation. Older snapshots still require their original recovery key.

### Resume one installation

Only after reconciliation succeeds and the original remains isolated, confirm the same report again. A changed review state requires fresh reconciliation.

```bash
read -rs -p 'Recovered owner password ' owner_password
printf '%s\n' "$owner_password" | "${hive_copy[@]}" run --rm -T --no-deps hive resume --report-sha256 "$report_sha"
unset owner_password
"${hive_copy[@]}" up -d --wait
```

Mint fresh MCP credentials for the owner and agents that still need them. Confirm the next action and delivery count before retrying any interrupted work. Keep the original stopped.

**Switching back** requires the same process in reverse. Stop the recovered pair. Export a new `source-report` from that project against the original snapshot and manifest digest. Review every change since the cutoff, including changes after cutover. Point the original project at its own service credential. Start only its relay for verification. Run `reconcile` and then `resume` against the original volume with its owner password and the reverse report's trusted digest. Only then start the original pair. Prior reports cannot authorize the reverse switch.

## Verify the installation

Use Node 24.5 or newer and OpenSSL. Install the web and runner dependencies, install Chromium for Playwright and build the host release binary at `server/target/release/hive`. From the repository root run `bash scripts/install-claude.sh 2.1.347 "$HOME/hive-test-cli"` with a new private output directory. Keep the complete signed installer output together, including `signer.asc`, `manifest.json`, `manifest.json.sig` and `claude`. Export `HIVE_TEST_CLAUDE="$HOME/hive-test-cli/claude"` and `HIVE_SESSION_BINARY="$PWD/server/target/release/hive-session"`. Run `bash tests/self-host/compose-smoke.sh`. This creates a unique local project with synthetic secrets, an HTTPS fixture and no paid provider requests. It checks the browser, API, independent MCP client, container isolation, key reuse, recovery and reverse cutover. When Docker Desktop cannot bind the checkout, the drill alone uses Compose configs and environment-backed synthetic secrets in writable test containers. Keep the production services on a local Linux engine with file mounts.

For independent host proof on Ubuntu 24.04 x86-64, use Node 24.5 or newer, current signed Ubuntu package indexes, `mkfs.ext4`, a built release and installed runner dependencies. Run `bash tests/self-host/two-host-smoke.sh` from the repository root. It extracts distribution QEMU and kernel packages under a private temporary directory without installing system packages. Software emulation boots two guests with distinct disks and boot IDs. They reach a controlled HTTPS service and transfer a Work attachment through Hive. The drill exercises lost contact, revocation and recovery before removing its guest files. No KVM or external provider account is needed.

The separate [trusted Claude drill](../tests/self-host/claude-smoke.sh) requires explicit paid authorization for an exact, clean candidate. Supply `HIVE_CLAUDE_BINARY`, `HIVE_CLAUDE_SHA256`, `HIVE_TRUSTED_SHA`, a private external `HIVE_CLAUDE_KEY_FILE`, `HIVE_MODEL`, `HIVE_MAX_TURNS=1`, `HIVE_SECONDS` and `HIVE_BUDGET_USD` only in the isolated operator environment. Never run this in PR jobs. A new revision needs new authorization and evidence.

For diagnostics, use a private, new capture directory per service and the same project and profile that ran the command. Review sequence gaps and rotation before relying on missing events. Keep raw logs private. See the [execution and recovery decision](adr/0012-live-runtime.md) for the authority model.

```bash
"${hive_copy[@]}" logs --no-color --no-log-prefix hive | python3 scripts/collect-logs.py "$capture"
python3 scripts/collect-logs.py --read "$capture" | jq -c --arg op "$operation_id" \
  'select(.operationId == $op or .parentOperationId == $op)'
```

For a failed restore, check the `restore` outcome and last validated stage. If `restore-durability-unconfirmed` appears, the database was published but the filesystem did not confirm the directory update. Keep that target offline and repeat the restore in a fresh empty directory. Recheck the independently stored digest, application and schema versions and available space. For a blocked cutover, inspect `unresolved-attempts`, `recovery-key-mismatch` or `later-access-denied`. See [service diagnostics](../server/README.md#diagnose-an-operation) for request correlation.

## Connect a worker

Keep Hive and its [private relay](#enable-automation) running. The relay makes provider requests for every worker. Workers need outbound HTTPS access and a trusted host. Keep the database, host credentials, provider keys and login directories off worker machines.

1. Forward `/runner/` through the HTTPS proxy. Preserve Host, Origin, Authorization, the `X-Hive-*` and MCP headers, and streaming responses. Allow bodies up to 16 MiB. Keep headers, bodies and credentials out of proxy logs. Use a certificate the worker trusts.
2. In **Settings → Remote runners**, enter a unique machine name and choose **Add runner**. Transfer the one-time credential privately to a file outside the checkout on the worker. Restrict it to the operator with mode `0600`. Hide it in Hive. If you lose the credential, revoke that runner and enroll again.
3. On the worker, use the same Hive release and a separate Compose project. Replace the example origin and file path.

```bash
export HIVE_RUNNER_URL=https://hive.example
export HIVE_RUNNER_FILE="$HOME/.config/hive/runner.key"
export HIVE_RUNNER_CAPACITY=2
worker=(docker compose -p hive-worker -f compat/compose.remote.yaml --profile runner)
"${worker[@]}" up -d --build
```

For Claude Code export `HIVE_CLAUDE_BINARY` and `HIVE_CLAUDE_SHA256` from the verified installation, use the deployment mount and append `-f compat/compose.claude.yaml` to the worker command before starting. For released images use a pinned runner digest and `--no-build`.

4. Check **Settings → Remote runners** for the installed harness, version, revision, status and occupied or quarantined slots. Capacity accepts 0 through 256 slots and defaults to 1. Hive counts starting, running and cancelling attempts. An agent's Scale limits total concurrent assignments across machines. Reducing Scale allows active work to finish before another claim.
5. To retire a worker, wait for active assignments to finish, revoke it in Settings, then run `"${worker[@]}" down`. If the machine is lost, revoke immediately. This stops new authorizations. A provider may already have received a request, and the worker may retain content already delivered to it.

**Queued work.** **Automatic** is the default. Choose **View work on board** from an agent profile or use **Filter by agent** on the board. This shows open work across teams, with the first 20 tickets in each column and **Show more** for longer lists. In **Manual**, choose **Start** on the card for the intended action. If the runner is offline or busy, the choice waits instead of taking a slot or consuming provider usage. A model save or **Start** is not consent to native execution. Inspect **Run history** for a missing/wrong harness, full runner, independent runtime authorization, provider configuration, or ticket stop. A direct question under the owner’s brief can be answered on the original ticket. For a linked answer, open the exact origin attempt from that thread.

**Run history.** Open the agent’s **Run history** tab to see the newest 25 attempts. Filter by status or use **Older** and **Newer** to change pages. Expand a run to inspect usage, tool activity and provider traces. A link to a specific attempt opens its details directly.

**Incomplete usage** means at least one portable request has no confirmed usage receipt. This can appear while a response is streaming. If it remains after completion, check charges with your provider. A committed action stays committed. Retrying solely to recover counts can repeat work. A portable agent can check `remainingTurns` in a scoped `ticket_read` or `ticket_progress` response. This snapshot counts admitted requests, including a response still streaming. The limit applies to the entire attempt. Claude Code may use an additional turn to summarize a page fetched with `WebFetch` or to perform a provider-hosted search with `WebSearch`. Search requires support from the configured provider. If a gateway asks the client to perform the hosted search, Hive reports search as unavailable to Claude and logs `client-web-search`. No search runs on the client.

### Interrupted work

Workers poll Hive under a 15-second lease. A lost heartbeat, revocation or backend restart invalidates prior assignments. Hive keeps committed ticket changes. For an uncertain attempt, compare **Run history** with provider records and external effects. Enter a reconciliation note and choose **Record resolution**. Select **Retry work** only when another attempt is safe. A reconnect alone cannot retry uncertain work. [Source pause and recovery](#recover-to-an-empty-volume) invalidate worker credentials. Enroll fresh identities only on the active installation after resume.

### Verify the worker connection

With Node 24.5 or newer, OpenSSL, the installed runner dependencies and a rebuilt release binary, run [the Docker drill](../tests/self-host/remote-smoke.sh) with `bash tests/self-host/remote-smoke.sh`. On an Ubuntu 24.04 x86-64 host with current signed archive indexes, run `bash tests/self-host/two-host-smoke.sh` for [two disposable Linux guests](../tests/self-host/two-host-smoke.sh). This uses software emulation, temporary guest disks and an ephemeral test certificate. Both drills test a real file handoff, a lost response after commit, a refused provider send after revocation and an explicit retry with direct-manager approval. They use synthetic credentials and a controlled HTTPS provider.

## Provider diagnostics

Copy the trace UUID from Run history on the ticket, or the reference next to a provider failure in Root chat. In the Compose directory, replace TRACE with that UUID and run the following command locally.

```sh
docker compose logs --no-log-prefix --no-color hive-server | jq -R 'fromjson? | select(.operationId == "TRACE")'
```

For a legacy installation match the trace to `requestId` in the relay log. Check the destination, status, retry count and `responseBody`. A gateway can map Messages to a route that rejects function tools with reasoning. Configure a route that supports both and verify with a tool request before retrying work. Check for an existing committed action first. A greeting can end a turn while Root keeps the conversation slot.

For portable attempts with an agent environment profile or session bindings, Hive omits provider response bodies even at ERROR, debug and trace. Use the trace, status, duration and reason instead. For ordinary attempts the portable server logs errors at ERROR. Successful response bodies require `logging.level: debug` or trace. The first 8 KiB can include model output, proposed tool arguments or echoed user data, even at ERROR when a stream fails. `truncated` marks a partial capture. Access Docker logs only on a trusted host. Use [the collector](../scripts/collect-logs.py) for exports. It removes raw bodies before writing files. The default Compose file rotates five 10 MiB files per service. Set `HIVE_LOG_MAX_SIZE` and `HIVE_LOG_MAX_FILES` before recreating containers to adjust retention. Existing Compose copies keep their own limits.

Keep a copy of the matching collector when rolling back. Older collectors reject the new response fields and may stop partway through an export. Use the newer collector to read retained captures and repeat any interrupted export into a fresh directory while the source logs are available.

See [the diagnostics decision](adr/0016-provider-diagnostics.md) for the fields retained across retries and restarts.
