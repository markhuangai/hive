ALTER TABLE model_capabilities ADD COLUMN verified INTEGER NOT NULL DEFAULT 1 CHECK(verified IN (0,1));
-- Unverified legacy declarations may disagree across agents. Retain only their intersection.
INSERT INTO model_capabilities(connection_id,destination_revision,model,levels,verified)
SELECT b.connection_id,b.destination_revision,b.model,
       (SELECT json_group_array(DISTINCT l.value) FROM json_each(b.levels) l
          WHERE NOT EXISTS (
             SELECT 1 FROM agent_bindings peer WHERE peer.connection_id=b.connection_id
              AND peer.destination_revision=b.destination_revision AND peer.model=b.model
              AND NOT EXISTS(SELECT 1 FROM json_each(peer.levels) v WHERE v.value=l.value)
          )),0
FROM agent_bindings b
WHERE NOT EXISTS (SELECT 1 FROM model_capabilities m WHERE m.connection_id=b.connection_id
                   AND m.destination_revision=b.destination_revision AND m.model=b.model)
GROUP BY b.connection_id,b.destination_revision,b.model;
-- These bindings could never run before this release. Activation now incurs provider charges.
UPDATE agent_bindings SET enabled=0 WHERE enabled AND connection_id IN (
    SELECT id FROM provider_connections WHERE provider='openai'
);

CREATE TABLE price_previews (
    connection_id TEXT NOT NULL REFERENCES provider_connections(id) ON DELETE CASCADE,
    destination_revision INTEGER NOT NULL, model TEXT NOT NULL,
    quote_id TEXT NOT NULL, quote TEXT NOT NULL CHECK(json_valid(quote)),
    PRIMARY KEY(connection_id,destination_revision,model)
);
CREATE TABLE model_prices (
    connection_id TEXT NOT NULL REFERENCES provider_connections(id) ON DELETE CASCADE,
    destination_revision INTEGER NOT NULL, model TEXT NOT NULL, revision INTEGER NOT NULL,
    catalog TEXT CHECK (catalog IS NULL OR json_valid(catalog)),
    custom TEXT CHECK (custom IS NULL OR json_valid(custom)),
    CHECK (catalog IS NOT NULL OR custom IS NOT NULL),
    PRIMARY KEY(connection_id,destination_revision,model)
);
CREATE TRIGGER model_price_added AFTER INSERT ON model_prices BEGIN
    INSERT INTO change_log(kind,subject) VALUES('model_prices.insert',NEW.connection_id);
END;
CREATE TRIGGER model_price_changed AFTER UPDATE ON model_prices BEGIN
    INSERT INTO change_log(kind,subject) VALUES('model_prices.update',NEW.connection_id);
END;

CREATE TABLE tool_policies (
    id TEXT PRIMARY KEY,
    agent_id TEXT REFERENCES agents(id),
    ticket_key TEXT REFERENCES tickets(ticket_key),
    policy TEXT NOT NULL CHECK(json_type(policy)='object'),
    CHECK((agent_id IS NOT NULL)+(ticket_key IS NOT NULL)<=1)
);
INSERT INTO tool_policies(id,policy)
VALUES ('instance','{"files":"read_write","web":"public_web","hosts":[],"shell":"sandboxed","commands":[]}');
CREATE TRIGGER log_tool_policy_insert AFTER INSERT ON tool_policies BEGIN
    INSERT INTO change_log(kind,subject) VALUES('tool_policy.insert',NEW.id);
END;
CREATE TRIGGER log_tool_policy_update AFTER UPDATE ON tool_policies BEGIN
    INSERT INTO change_log(kind,subject) VALUES(
        CASE WHEN OLD.policy=NEW.policy THEN 'tool_policy.saved' ELSE 'tool_policy.update' END,NEW.id
    );
END;

CREATE INDEX runtime_events_by_attempt ON runtime_events(attempt_id);

CREATE TABLE tool_calls (
    call_id TEXT PRIMARY KEY NOT NULL,
    attempt_id TEXT NOT NULL REFERENCES runtime_attempts(id),
    tool TEXT NOT NULL, target TEXT NOT NULL, mode TEXT NOT NULL,
    decision TEXT NOT NULL CHECK(decision IN ('allow','deny')),
    outcome TEXT NOT NULL CHECK(outcome IN ('uncertain','denied','failed','completed')),
    reason TEXT NOT NULL,
    duration_ms INTEGER, exit_status INTEGER,
    byte_count INTEGER, hop INTEGER, address_class TEXT
);
CREATE INDEX tool_calls_by_attempt ON tool_calls(attempt_id);
CREATE TRIGGER log_tool_call_insert AFTER INSERT ON tool_calls BEGIN
    INSERT INTO change_log(kind,subject) VALUES('tool_call.insert',NEW.call_id);
END;
CREATE TRIGGER log_tool_call_update AFTER UPDATE ON tool_calls BEGIN
    INSERT INTO change_log(kind,subject) VALUES('tool_call.update',NEW.call_id);
END;

CREATE TABLE remote_runners (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 80),
    token_digest BLOB UNIQUE,
    instance TEXT,
    epoch INTEGER NOT NULL DEFAULT 0 CHECK(epoch >= 0),
    lease_until INTEGER NOT NULL DEFAULT 0,
    capacity INTEGER NOT NULL DEFAULT 0 CHECK(capacity BETWEEN 0 AND 256),
    claude INTEGER NOT NULL DEFAULT 0 CHECK(claude IN (0,1)),
    openai INTEGER NOT NULL DEFAULT 0 CHECK(openai IN (0,1)),
    workspace INTEGER NOT NULL DEFAULT 0 CHECK(workspace IN (0,1)),
    shell INTEGER NOT NULL DEFAULT 0 CHECK(shell IN (0,1)),
    CHECK(token_digest IS NULL OR length(token_digest)=32)
);
CREATE TABLE runner_changes (
    operation_id TEXT PRIMARY KEY NOT NULL,
    runner_id TEXT NOT NULL REFERENCES remote_runners(id),
    intent BLOB NOT NULL
);
CREATE TRIGGER log_runner_changes AFTER INSERT ON runner_changes BEGIN
    INSERT INTO change_log(kind,subject) VALUES('runner.access',NEW.runner_id);
END;
ALTER TABLE runtime_attempts ADD COLUMN runner_id TEXT REFERENCES remote_runners(id);
ALTER TABLE runtime_attempts ADD COLUMN runner_epoch INTEGER;
CREATE INDEX active_runner_jobs ON runtime_attempts(runner_id,runner_epoch)
    WHERE status IN ('starting','running','cancelling');

CREATE TABLE ticket_attachments (
    id TEXT PRIMARY KEY NOT NULL,
    ticket_key TEXT NOT NULL REFERENCES tickets(ticket_key),
    name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
    size INTEGER NOT NULL CHECK(size BETWEEN 0 AND 8388608),
    digest TEXT NOT NULL CHECK(length(digest)=64),
    uploader TEXT NOT NULL REFERENCES agents(id),
    claim_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL REFERENCES runtime_attempts(id),
    operation_id TEXT NOT NULL UNIQUE,
    data BLOB NOT NULL CHECK(typeof(data)='blob' AND size=length(data))
);
CREATE INDEX attachment_ticket ON ticket_attachments(ticket_key);
CREATE TRIGGER log_attachment AFTER INSERT ON ticket_attachments BEGIN
    INSERT INTO change_log(kind,subject) VALUES('attachment.published',NEW.id);
END;
