CREATE TABLE companies (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    id TEXT NOT NULL UNIQUE,
    owner_id TEXT NOT NULL REFERENCES owners(owner_id),
    name TEXT NOT NULL CHECK (length(trim(name)) > 0),
    root_agent_id TEXT NOT NULL REFERENCES agents(id) DEFERRABLE INITIALLY DEFERRED,
    board_id TEXT NOT NULL REFERENCES boards(id) DEFERRABLE INITIALLY DEFERRED,
    revision INTEGER NOT NULL CHECK (revision >= 0),
    setup_operation_id TEXT NOT NULL UNIQUE,
    setup_company_name TEXT NOT NULL,
    setup_manager_name TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE TABLE agents (
    id TEXT PRIMARY KEY,
    company_id TEXT NOT NULL REFERENCES companies(id),
    kind TEXT NOT NULL CHECK (kind IN ('manager', 'sme')),
    name TEXT NOT NULL CHECK (length(trim(name)) > 0),
    manager_id TEXT REFERENCES agents(id) DEFERRABLE INITIALLY DEFERRED,
    role TEXT NOT NULL,
    responsibilities TEXT NOT NULL,
    scale INTEGER,
    created_at TEXT NOT NULL,
    CHECK ((kind = 'manager' AND scale IS NULL) OR
           (kind = 'sme' AND manager_id IS NOT NULL AND scale >= 1))
);
CREATE UNIQUE INDEX one_root_agent ON agents(company_id) WHERE manager_id IS NULL;
CREATE TABLE boards (
    id TEXT PRIMARY KEY,
    company_id TEXT NOT NULL REFERENCES companies(id),
    owner_agent_id TEXT NOT NULL UNIQUE REFERENCES agents(id),
    team_name TEXT NOT NULL CHECK (length(trim(team_name)) > 0),
    prefix TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL
);
CREATE TABLE prefixes (
    prefix TEXT PRIMARY KEY,
    board_id TEXT NOT NULL,
    issued_at TEXT NOT NULL
);
CREATE TABLE agent_credentials (
    credential_id TEXT PRIMARY KEY,
    operation_id TEXT NOT NULL UNIQUE,
    owner_id TEXT NOT NULL REFERENCES owners(owner_id),
    agent_id TEXT NOT NULL REFERENCES agents(id),
    digest BLOB NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER
);
CREATE UNIQUE INDEX one_active_agent_credential ON agent_credentials(agent_id) WHERE revoked_at IS NULL;
