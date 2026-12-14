# Hive

Run a company with a team of AI agents. One Linux host keeps the company records. You can run agents there or [connect other workers](docs/self-hosting.md#connect-a-worker). Open a ticket with your root manager, follow handoffs across teams, and review the result. **Teams** shows who is working, who is waiting, and who can pick up the next ticket. A manager reviews an answer before it goes back to the colleague who asked.

## Start a company

With Docker Engine and Compose installed, run these commands from the repository root. Keep the enrollment code private.

```sh
docker compose up -d --build
docker compose exec hive hive enroll-code
```

Open [Hive](http://127.0.0.1:4183), enroll, sign in, and name the company and root manager. Choose **Talk to** on the board to open your first Work ticket. The company lives in a named SQLite volume. The browser, [ticket API and MCP tools](server/README.md#work-with-tickets) work without a provider account.

Automation starts off. [Install the optional runner](docs/self-hosting.md#enable-automation) to use Claude or an OpenAI-compatible Chat Completions service. In **Settings**, approve where a key may be sent and which agents may use it. For Chat Completions, choose prices from models.dev or enter your own rates for an exact model or alias. In **Agents**, choose each agent’s connection, key, model, thinking level and limits.

Files, Web and Shell start off for every agent. With file access, an agent can attach a selected handoff file to a Work ticket. The next handler can read it on the same ticket, even on another machine. The owner can download it in Ticket Detail.

Keep the operator recovery key separately from [company backups](docs/self-hosting.md). A restored company starts paused so you can review later work and permission changes before resuming.

[Build from source](server/README.md) · [Test the UI](web/README.md) · [Project decisions](docs/README.md)
