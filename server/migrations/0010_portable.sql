CREATE TABLE portable_store (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    document_hash BLOB NOT NULL,
    providers_disabled INTEGER NOT NULL DEFAULT 0,
    local_runner TEXT REFERENCES remote_runners(id)
);
CREATE TABLE portable_pending (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    operation_id TEXT NOT NULL UNIQUE REFERENCES provider_writes(operation_id),
    next_hash BLOB NOT NULL,
    staging TEXT NOT NULL,
    inode INTEGER NOT NULL
);
CREATE TABLE portable_providers (
    connection_id TEXT PRIMARY KEY REFERENCES provider_connections(id),
    verifier BLOB NOT NULL,
    review_denied INTEGER NOT NULL DEFAULT 0 CHECK(review_denied IN (0,1)),
    auth TEXT NOT NULL CHECK(auth IN ('bearer','x-api-key')),
    allowed TEXT NOT NULL CHECK(json_type(allowed)='array'),
    discovered TEXT CHECK(discovered IS NULL OR json_type(discovered)='array')
);
CREATE TABLE portable_bindings (
    agent_id TEXT PRIMARY KEY REFERENCES agents(id),
    connection_id TEXT NOT NULL REFERENCES portable_providers(connection_id),
    destination_revision INTEGER NOT NULL,
    model TEXT NOT NULL,
    effort TEXT,
    enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
    harness TEXT NOT NULL CHECK(harness IN ('claude','codex')),
    max_turns INTEGER NOT NULL CHECK(max_turns BETWEEN 1 AND 10000),
    seconds INTEGER NOT NULL CHECK(seconds BETWEEN 1 AND 86400)
);
CREATE VIEW effective_bindings AS
    SELECT agent_id,connection_id,key_id,destination_revision,model,effort,max_turns,seconds,budget,enabled,levels,harness
    FROM agent_bindings WHERE NOT EXISTS (SELECT 1 FROM portable_store)
    UNION ALL
    SELECT agent_id,connection_id,connection_id,destination_revision,model,effort,max_turns,seconds,NULL,enabled,'[]',harness
    FROM portable_bindings WHERE EXISTS (SELECT 1 FROM portable_store);
CREATE TRIGGER portable_binding_created AFTER INSERT ON portable_bindings BEGIN
    INSERT INTO change_log(kind,subject) VALUES('agent_bindings.insert',NEW.agent_id);
END;
CREATE TRIGGER portable_binding_changed AFTER UPDATE ON portable_bindings BEGIN
    INSERT INTO change_log(kind,subject) VALUES('agent_bindings.update',NEW.agent_id);
    UPDATE runtime_attempts SET status='cancelling',lease_until=min(lease_until,unixepoch()),
      token_digest=NULL,reason='binding-changed',cancel_generation=cancel_generation+1
      WHERE agent_id=NEW.agent_id AND status IN ('starting','running');
END;
ALTER TABLE remote_runners ADD COLUMN local_only INTEGER NOT NULL DEFAULT 0 CHECK(local_only IN (0,1));
ALTER TABLE remote_runners ADD COLUMN name_pending INTEGER NOT NULL DEFAULT 0 CHECK(name_pending IN (0,1));
CREATE TABLE local_publication (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    runner_id TEXT NOT NULL REFERENCES remote_runners(id),
    staging TEXT NOT NULL
);
CREATE VIEW eligible_models AS
    SELECT p.connection_id, m.value model FROM portable_providers p, json_each(p.allowed) m
    WHERE p.discovered IS NULL OR m.value IN (SELECT value FROM json_each(p.discovered));
