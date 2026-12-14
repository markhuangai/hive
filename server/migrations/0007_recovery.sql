CREATE TABLE recovery (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    snapshot_id TEXT NOT NULL,
    manifest_sha256 TEXT NOT NULL,
    source_installation_id TEXT NOT NULL,
    cutoff INTEGER NOT NULL,
    previous_password_hash TEXT,
    issued_report_sha256 TEXT,
    peer_report_sha256 TEXT,
    reviewed_seq INTEGER
);

-- Capture insertion order once. SQLite may renumber implicit rowids during VACUUM INTO.
ALTER TABLE ticket_blockers ADD COLUMN tie_order INTEGER;
UPDATE ticket_blockers SET tie_order = rowid;
CREATE UNIQUE INDEX blocker_order ON ticket_blockers(tie_order);
CREATE TRIGGER order_blockers AFTER INSERT ON ticket_blockers BEGIN
    UPDATE ticket_blockers SET tie_order = (SELECT coalesce(max(tie_order), 0) + 1 FROM ticket_blockers) WHERE id = NEW.id;
END;
ALTER TABLE clarifications ADD COLUMN tie_order INTEGER;
UPDATE clarifications SET tie_order = rowid;
CREATE UNIQUE INDEX clarification_order ON clarifications(tie_order);
CREATE TRIGGER order_clarifications AFTER INSERT ON clarifications BEGIN
    UPDATE clarifications SET tie_order = (SELECT coalesce(max(tie_order), 0) + 1 FROM clarifications) WHERE id = NEW.id;
END;
ALTER TABLE assistance ADD COLUMN tie_order INTEGER;
UPDATE assistance SET tie_order = rowid;
CREATE UNIQUE INDEX assistance_order ON assistance(tie_order);
CREATE TRIGGER order_assistance AFTER INSERT ON assistance BEGIN
    UPDATE assistance SET tie_order = (SELECT coalesce(max(tie_order), 0) + 1 FROM assistance) WHERE id = NEW.id;
END;

CREATE TRIGGER log_removed_grant AFTER DELETE ON provider_grants BEGIN
    INSERT INTO change_log(kind,subject) VALUES('grant.removed',json_array(OLD.key_id,OLD.agent_id));
END;
CREATE TRIGGER log_removed_approval AFTER DELETE ON provider_approvals BEGIN
    INSERT INTO change_log(kind,subject) VALUES('approval.removed',json_array(OLD.key_id,OLD.connection_id));
END;
CREATE TRIGGER log_write_start AFTER INSERT ON provider_writes BEGIN
    INSERT INTO change_log(kind,subject) VALUES('write.' || NEW.status,NEW.operation_id);
END;
CREATE TRIGGER log_write_result AFTER UPDATE ON provider_writes BEGIN
    INSERT INTO change_log(kind,subject) VALUES('write.' || NEW.status,NEW.operation_id);
END;
