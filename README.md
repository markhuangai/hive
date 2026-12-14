# Hive

Run a company with a team of AI agents on one Linux host. Open a ticket with your root manager, follow handoffs across teams, and review the result. **Teams** shows who is working, who is waiting, and who can pick up the next ticket. A manager reviews an answer before it goes back to the colleague who asked.

## Start a company

With Docker Engine and Compose installed, run these commands from the repository root. Keep the enrollment code private.

```sh
docker compose up -d --build
docker compose exec hive hive enroll-code
```

Open [Hive](http://127.0.0.1:4183), enroll, sign in, and name the company and root manager. Choose **Talk to** on the board to open your first Work ticket. The company lives in a named SQLite volume. The browser, [ticket API and MCP tools](server/README.md#work-with-tickets) work without a provider account.

Automation starts off. To enable it, [install the optional Claude runner](docs/self-hosting.md). Save a named connection in **Settings**, approve the key’s destination, and grant access to specific agents. In **Agents**, choose the saved connection, model, thinking level and limits for each agent. Several agents can share a key. OpenAI-compatible connections can be saved for later use. Only Claude executes work in this release.

Keep the operator recovery key separately from [company backups](docs/self-hosting.md). A restored company starts paused so you can review later work and permission changes before resuming.

[Build from source](server/README.md) · [Test the UI](web/README.md) · [Project decisions](docs/README.md)
