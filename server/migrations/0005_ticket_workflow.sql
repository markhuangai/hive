-- Copy the v4 graph in dependency order. Issued numbers belong to the issuer even after a move.
ALTER TABLE tickets RENAME TO tickets_v4;
ALTER TABLE ticket_messages RENAME TO messages_v4;
ALTER TABLE ticket_receipts RENAME TO receipts_v4;

CREATE TABLE tickets (
    id TEXT PRIMARY KEY NOT NULL,
    ticket_key TEXT NOT NULL UNIQUE,
    number INTEGER NOT NULL CHECK (number BETWEEN 1 AND 9007199254740991),
    company_id TEXT NOT NULL REFERENCES companies(id),
    issuer_id TEXT NOT NULL REFERENCES boards(id),
    board_id TEXT NOT NULL REFERENCES boards(id),
    requester_id TEXT NOT NULL,
    assignee_id TEXT NOT NULL REFERENCES agents(id),
    parent_id TEXT REFERENCES tickets(id),
    kind TEXT NOT NULL CHECK (kind IN ('work','question')),
    status TEXT NOT NULL CHECK (status IN ('todo','in-progress','waiting','in-review','done')),
    ready_ms INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL,
    brief TEXT CHECK (json_valid(brief)),
    UNIQUE (issuer_id, number)
);
CREATE INDEX children ON tickets(parent_id);
CREATE INDEX board_order ON tickets(board_id,ready_ms,number,ticket_key);
INSERT INTO tickets
SELECT id,ticket_key,number,company_id,board_id,board_id,requester_id,assignee_id,NULL,'work',
       CASE WHEN attempt_id IS NULL THEN 'todo' ELSE 'in-progress' END,
       ready_ms,coalesce(claimed_ms,ready_ms),NULL FROM tickets_v4;

CREATE TABLE ticket_messages (
    id TEXT PRIMARY KEY NOT NULL,
    ticket_id TEXT NOT NULL REFERENCES tickets(id),
    position INTEGER NOT NULL CHECK (position > 0),
    owner_id TEXT REFERENCES owners(owner_id),
    agent_id TEXT REFERENCES agents(id),
    body TEXT NOT NULL CHECK(length(trim(body))>0),
    sent_ms INTEGER NOT NULL,
    operation_id TEXT NOT NULL,
    CHECK ((owner_id IS NULL) <> (agent_id IS NULL)),
    UNIQUE(ticket_id,position)
);
INSERT INTO ticket_messages SELECT * FROM messages_v4;

CREATE TABLE ticket_activity (
    id TEXT PRIMARY KEY NOT NULL,
    ticket_id TEXT NOT NULL REFERENCES tickets(id),
    position INTEGER NOT NULL CHECK(position > 0),
    actor TEXT NOT NULL,
    at_ms INTEGER NOT NULL,
    operation_id TEXT NOT NULL,
    detail TEXT NOT NULL CHECK(json_valid(detail)),
    UNIQUE(ticket_id,position)
);
INSERT INTO ticket_activity
SELECT t.creation_id,t.id,1,t.requester_id,t.ready_ms,m.operation_id,
       json_object('kind','ticket-created','toStatus','todo')
FROM tickets_v4 t LEFT JOIN messages_v4 m ON m.ticket_id=t.id AND m.position=1;
INSERT INTO ticket_activity
SELECT attempt_id,id,2,assignee_id,claimed_ms,claim_operation,
       json_object('kind','ticket-claimed','fromStatus','todo','toStatus','in-progress')
FROM tickets_v4 WHERE attempt_id IS NOT NULL;

CREATE TABLE ticket_actions (
    id TEXT PRIMARY KEY NOT NULL,
    ticket_id TEXT NOT NULL REFERENCES tickets(id),
    actor TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('assignment','review','clarification','dispatch')),
    ready_ms INTEGER NOT NULL,
    paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)),
    attempt_id TEXT UNIQUE,
    slot INTEGER CHECK(slot>0),
    claimed_ms INTEGER,
    CHECK ((attempt_id IS NULL)=(slot IS NULL) AND (slot IS NULL)=(claimed_ms IS NULL)),
    CHECK (paused=0 OR slot IS NULL),
    UNIQUE(actor,slot)
);
CREATE INDEX actor_queue ON ticket_actions(actor,paused,ready_ms);
CREATE UNIQUE INDEX one_primary_action ON ticket_actions(ticket_id) WHERE kind IN ('assignment','review');
INSERT INTO ticket_actions(id,ticket_id,actor,kind,ready_ms,attempt_id,slot,claimed_ms)
SELECT id,id,assignee_id,'assignment',ready_ms,attempt_id,
       CASE WHEN attempt_id IS NOT NULL THEN 1 END,claimed_ms FROM tickets_v4;

CREATE TABLE ticket_receipts (
    owner_id TEXT NOT NULL REFERENCES owners(owner_id),
    principal_kind TEXT NOT NULL CHECK (principal_kind IN ('owner','agent')),
    principal_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    action TEXT NOT NULL,
    requested_key TEXT,
    ticket_id TEXT NOT NULL REFERENCES tickets(id),
    message_id TEXT REFERENCES ticket_messages(id),
    intent TEXT,
    result TEXT NOT NULL CHECK(json_valid(result)),
    PRIMARY KEY (owner_id,principal_kind,principal_id,operation_id)
);
INSERT INTO ticket_receipts
SELECT r.*,NULL,CASE WHEN r.action='ticket.claim' THEN json_object('executionAttemptId',t.attempt_id)
                    ELSE json_object('messageId',r.message_id) END
FROM receipts_v4 r JOIN tickets_v4 t ON t.id=r.ticket_id;
DROP TABLE receipts_v4;
DROP TABLE messages_v4;
DROP TABLE tickets_v4;

CREATE VIEW ticket_rows AS
SELECT t.*,first.id opening_id,first.body opening_body,last.position message_count,
       last.sent_ms latest_ms,last.agent_id latest_agent,
       (SELECT count(*) FROM ticket_activity h WHERE h.ticket_id=t.id) activity_count,
       a.attempt_id,a.claimed_ms
FROM tickets t
LEFT JOIN ticket_messages first ON first.ticket_id=t.id AND first.position=1
LEFT JOIN ticket_messages last ON last.ticket_id=t.id AND last.position=(
    SELECT max(position) FROM ticket_messages WHERE ticket_id=t.id)
LEFT JOIN ticket_actions a ON a.ticket_id=t.id AND a.kind='assignment';

CREATE TABLE ticket_blockers (
    id TEXT PRIMARY KEY NOT NULL,
    ticket_id TEXT NOT NULL REFERENCES tickets(id),
    subject TEXT UNIQUE NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('clarification','question')),
    created_ms INTEGER NOT NULL,
    resolved_ms INTEGER,
    resolved_by TEXT
);
CREATE INDEX active_blockers ON ticket_blockers(ticket_id, resolved_ms);
CREATE TABLE clarifications (
    id TEXT PRIMARY KEY NOT NULL,
    ticket_id TEXT NOT NULL REFERENCES tickets(id),
    requester TEXT NOT NULL,
    respondent TEXT NOT NULL,
    route TEXT NOT NULL CHECK(route IN ('brief','escalation')),
    question TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    created_ms INTEGER NOT NULL,
    updated_ms INTEGER NOT NULL,
    hops TEXT NOT NULL CHECK(json_valid(hops)),
    owner_key TEXT UNIQUE REFERENCES tickets(ticket_key),
    resolution TEXT CHECK(json_valid(resolution))
);
CREATE INDEX ticket_clarifications ON clarifications(ticket_id);

CREATE TABLE revisions (
    id TEXT PRIMARY KEY NOT NULL,
    ticket_id TEXT NOT NULL REFERENCES tickets(id),
    number INTEGER NOT NULL CHECK(number>0),
    author TEXT NOT NULL REFERENCES agents(id),
    attempt TEXT NOT NULL UNIQUE,
    submitted_ms INTEGER NOT NULL,
    operation_id TEXT NOT NULL,
    result TEXT NOT NULL CHECK(length(trim(result))>0),
    evidence TEXT NOT NULL CHECK(json_type(evidence)='array'),
    UNIQUE(ticket_id,number)
);
CREATE TABLE review_decisions (
    revision_id TEXT PRIMARY KEY NOT NULL REFERENCES revisions(id),
    reviewer TEXT NOT NULL,
    decision TEXT NOT NULL CHECK(json_valid(decision))
);
CREATE VIEW review_rows AS
SELECT r.*,coalesce(d.reviewer,a.actor) reviewer,d.decision,a.paused,a.claimed_ms,a.attempt_id
FROM revisions r LEFT JOIN ticket_actions a ON a.id=r.id
LEFT JOIN review_decisions d ON d.revision_id=r.id;

CREATE TABLE assistance (
    id TEXT PRIMARY KEY NOT NULL,
    origin TEXT NOT NULL REFERENCES tickets(id),
    requester TEXT NOT NULL REFERENCES agents(id),
    router TEXT NOT NULL REFERENCES agents(id),
    receiver TEXT NOT NULL REFERENCES agents(id),
    target TEXT NOT NULL REFERENCES agents(id),
    prompt TEXT NOT NULL,
    created_ms INTEGER NOT NULL,
    metadata TEXT NOT NULL CHECK(json_valid(metadata)),
    question_key TEXT UNIQUE REFERENCES tickets(ticket_key),
    cancelled INTEGER NOT NULL DEFAULT 0 CHECK(cancelled IN (0,1))
);
CREATE INDEX origin_requests ON assistance(origin);
CREATE TABLE deliveries (
    id TEXT PRIMARY KEY NOT NULL,
    request_id TEXT UNIQUE NOT NULL REFERENCES assistance(id),
    revision_id TEXT UNIQUE NOT NULL REFERENCES revisions(id),
    detail TEXT NOT NULL CHECK(json_valid(detail))
);
