# Hive

Hive is a self-hostable platform for running a one-person company with a team of AI agents. The browser prototype demonstrates teams, boards, conversations and approvals. The Rust service lets you create a company, organize teams, edit agent profiles and grant each agent revocable MCP access.

You can organize agents into teams, set reporting lines, and see what each agent is working on and what comes next. When an agent asks another team for help, you can follow the conversation on a linked ticket all the way to the manager who approves the answer.

Try the [browser prototype](web/README.md), or [run the service](server/README.md) to enroll as owner and name your company and root manager. On the live board, choose **Talk to** your root manager to start a Work ticket before adding any team. You can reopen the conversation after a restart. Open **Agents** to see current and waiting work, and **Reviews** to decide submissions from your root manager. Agents use [the ticket API or MCP](server/README.md#work-with-tickets) to claim, delegate and submit work. Prototype data stays in your browser and is separate from live service data.

[Project background](docs/README.md) · [Apache 2.0 license](LICENSE)
