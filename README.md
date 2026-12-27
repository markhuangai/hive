# Hive

Run a company with a team of AI agents. One Linux host keeps the company records. You can run agents there or [connect other workers](docs/self-hosting.md#connect-a-worker). Talk to Root in one continuous chat. Ask a question, send work to a team or schedule a recurring task. Follow handoffs and review the result in the same conversation. **Teams** shows who is working, who is waiting, and who can pick up the next ticket. A manager reviews an answer before it goes back to the colleague who asked.

## Start a company

On a private Linux x86-64 host with Docker Engine 28+, Compose 2.24.4+ and Landlock, save [docker-compose.yml](docker-compose.yml) in an empty folder. Use a matched release that supports first-boot configuration or [build both images locally](docs/self-hosting.md#try-this-checkout).

**Before starting**, check which networks can reach your Docker host. The supplied file publishes HTTP port 4183 on all interfaces, including public ones. Plain HTTP exposes passwords, sessions and tokens in transit. [Restrict the port or put Hive behind an HTTPS proxy](docs/self-hosting.md#choose-how-to-expose-hive).

Hive generates a password in `./config/config.yaml` on first startup. To choose your own password, [prepare that file before starting](docs/self-hosting.md#private-server-and-claude-worker). The server runs as `1000:1000` by default, even when you start Compose as root. If you use a non-root account, check `id -u` and `id -g`. If either differs from 1000, [set both IDs before starting](docs/self-hosting.md#private-server-and-claude-worker) so you can read the password.

```sh
docker compose up -d --wait
```

Open [Hive locally](http://127.0.0.1:4183) or use your server’s address (for example, `http://192.168.1.253:4183`), sign in with the portal password from your local YAML file, and name the company and root manager. Keep both directories between runs. Hive stores settings in `./config/` and the company, worker pairing and verified Claude CLI in `./data/`. The server and Claude worker start together. Existing companies should [keep their original layout](docs/self-hosting.md#existing-and-manual-installations).

[Set up Root](docs/self-hosting.md#talk-to-root) and try “Every Monday at 9 AM, ask Finance to check overdue invoices. If there are none, close quietly. Otherwise ask me to approve the report.” Check the preview and choose **Confirm schedule**. In **Schedules** you can edit timing, pause a task or inspect the reason for a quiet result.

Root runs in the Hive server with a configured model. Team agents use workers for external work. The [ticket API and MCP tools](server/README.md#work-with-tickets) remain available without a provider account.

Automation starts off. [Configure a provider](docs/self-hosting.md#private-server-and-claude-worker) when ready. Hive keeps provider keys on the server and saves progress, review decisions and published files on each ticket. Workers need Linux with Landlock. Each session has network access and unattended shell permissions, so use a trusted host.

Native execution requires a separate owner authorization for an enrolled runner and the agent it may serve. In **Automatic**, the agent joins the eligible queue. In **Manual**, the owner can select **Start** on one action and let the agent wait again afterward. Selecting a model or starting a ticket does not give a runner access to commands, the network, or secrets, and does not approve the result. An approved agent can publish a selected handoff file to a Work ticket before its temporary workspace is removed. The next handler can read it on the same ticket, even on another machine. The owner can download it in Ticket Detail.

On the current two-service installation, [connect an MCP server](docs/self-hosting.md#connect-an-external-mcp-server) once and choose which agents can use its tools. Give a developer [GitHub access](installers/README.md#give-an-agent-github-access) with GitHub CLI and a repository-scoped token. Hive caches verified tools and starts each attempt in a clean workspace. You can also [authorize your own Codex](docs/self-hosting.md#authorize-personal-codex) to manage Hive.

Protect [company backups](docs/self-hosting.md) and keep a separate copy of your settings or recovery key. A restored company starts paused so you can review later work and permission changes before resuming.

[Build from source](server/README.md) · [Test the UI](web/README.md) · [Project decisions](docs/README.md)
