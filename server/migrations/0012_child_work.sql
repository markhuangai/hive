-- Extend the existing wait ledger without changing prior IDs or ordering.
CREATE TABLE next_blockers (
    id TEXT PRIMARY KEY NOT NULL,
    ticket_id TEXT NOT NULL REFERENCES tickets(id),
    subject TEXT UNIQUE NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('clarification','question','child')),
    created_ms INTEGER NOT NULL,
    resolved_ms INTEGER,
    resolved_by TEXT,
    tie_order INTEGER
);
INSERT INTO next_blockers SELECT id,ticket_id,subject,kind,created_ms,resolved_ms,resolved_by,tie_order FROM ticket_blockers;
DROP TABLE ticket_blockers;
ALTER TABLE next_blockers RENAME TO ticket_blockers;
CREATE INDEX active_blockers ON ticket_blockers(ticket_id, resolved_ms);
CREATE UNIQUE INDEX blocker_order ON ticket_blockers(tie_order);
CREATE TRIGGER order_blockers AFTER INSERT ON ticket_blockers BEGIN
    UPDATE ticket_blockers SET tie_order = (SELECT coalesce(max(tie_order), 0) + 1 FROM ticket_blockers) WHERE id = NEW.id;
END;
