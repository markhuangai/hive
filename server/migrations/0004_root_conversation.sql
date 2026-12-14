CREATE TABLE ticket_counters (
    board_id TEXT PRIMARY KEY REFERENCES boards(id),
    last_number INTEGER NOT NULL CHECK (last_number BETWEEN 1 AND 9007199254740991)
);

CREATE TABLE tickets (
    id TEXT PRIMARY KEY,
    ticket_key TEXT NOT NULL UNIQUE,
    number INTEGER NOT NULL CHECK (number BETWEEN 1 AND 9007199254740991),
    company_id TEXT NOT NULL REFERENCES companies(id),
    board_id TEXT NOT NULL REFERENCES boards(id),
    requester_id TEXT NOT NULL REFERENCES owners(owner_id),
    assignee_id TEXT NOT NULL REFERENCES agents(id),
    ready_ms INTEGER NOT NULL,
    creation_id TEXT NOT NULL UNIQUE,
    attempt_id TEXT UNIQUE,
    claim_operation TEXT,
    claimed_ms INTEGER,
    UNIQUE (board_id, number),
    CHECK ((attempt_id IS NULL) = (claimed_ms IS NULL) AND
           (attempt_id IS NULL) = (claim_operation IS NULL))
);
CREATE UNIQUE INDEX one_active_root_ticket ON tickets(assignee_id) WHERE attempt_id IS NOT NULL;
CREATE INDEX root_ready ON tickets(assignee_id, ready_ms, number) WHERE attempt_id IS NULL;

CREATE TABLE ticket_messages (
    id TEXT PRIMARY KEY,
    ticket_id TEXT NOT NULL REFERENCES tickets(id),
    position INTEGER NOT NULL CHECK (position > 0),
    owner_id TEXT REFERENCES owners(owner_id),
    agent_id TEXT REFERENCES agents(id),
    body TEXT NOT NULL CHECK (length(trim(body)) > 0),
    sent_ms INTEGER NOT NULL,
    operation_id TEXT NOT NULL,
    CHECK ((owner_id IS NULL) <> (agent_id IS NULL)),
    UNIQUE (ticket_id, position)
);

CREATE TABLE ticket_receipts (
    owner_id TEXT NOT NULL REFERENCES owners(owner_id),
    principal_kind TEXT NOT NULL CHECK (principal_kind IN ('owner','agent')),
    principal_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('ticket.create','ticket.claim','ticket.message.append')),
    requested_key TEXT,
    ticket_id TEXT NOT NULL REFERENCES tickets(id),
    message_id TEXT REFERENCES ticket_messages(id),
    CHECK ((action = 'ticket.claim') = (message_id IS NULL)),
    PRIMARY KEY (owner_id, principal_kind, principal_id, operation_id)
);
