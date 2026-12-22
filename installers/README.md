# Agent setup and installer cache

Use the [current Compose installation](../docker-compose.yml) and matching Linux x86-64 Hive worker images with Landlock. The first attempt that selects Git needs HTTPS access to `deb.debian.org`. GitHub CLI also needs `cli.github.com` and includes Git. Allow time for downloads within the attempt deadline.

## Give an agent GitHub access

1. Create a fine-grained GitHub personal access token restricted to the intended repositories. For a typical push and pull request, grant read and write access to Contents and Pull requests. Repository rules and organization approvals still apply.
2. Save the token as a string secret in the portal. In the agent environment select **GitHub CLI** and bind the secret to `GH_TOKEN`. Hive configures Git to ask `gh` for credentials on `https://github.com`. No interactive login is required.
3. Optionally add setup commands to configure the commit identity. Replace these examples with the intended author.

```bash
git config --global user.name "Example Bot"
git config --global user.email "bot@example.org"
```

Keep token values out of setup scripts, prompts and clone URLs. Setup and the native CLI can read every binding and use the network. Every runner you authorize for this agent, including later approvals, can receive these secrets. To stop an exposed token from working outside Hive, revoke it at GitHub.

## What persists

Hive starts a fresh workspace, home, config, cache and temporary directory for each attempt. File secrets use workspace-relative paths or a home prefix such as `~/.ssh/identity`. Hive creates them with mode `0600` and refuses overwrites, links, reserved paths and traversal. Each file may contain up to 256 KiB, with 512 KiB total.

After installation and authorization, setup runs once as the unprivileged session user with Bash `-eu -o pipefail`. Failure stops the attempt. Files written by setup remain available to the CLI. Shell exports and directory changes end with setup. Hive discards setup output, reaps processes and removes private files on exit. A slot with unconfirmed cleanup stops accepting work. Cleanup cannot undo a push or other remote action.

The [catalog](catalog.json) pins dependencies, sources, digests, scripts and version checks. Before releasing attempt secrets, the supervisor runs the [installer](debian.sh) without credentials and verifies both the archive and the extracted tree. A lock serializes installs and an atomic rename publishes each version. Later attempts recheck the tree and can reuse it offline. Only selected tools and their dependencies become readable in a session.

Compose mounts `./data/tools` at `/var/lib/hive-tools`. For a separate worker, mount a dedicated persistent directory there, owned by root with mode `0755`, writable by the supervisor and executable. Keep the cache outside `/usr` and separate from company data and private workspaces. If verification fails, stop the worker and inspect the affected version before moving it aside. A new attempt can download the pinned package again. Never update a cached executable in place.
