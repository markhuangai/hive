CREATE TABLE hive_runtime (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    installation_id TEXT NOT NULL, vault_id TEXT NOT NULL,
    paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)),
    revision INTEGER NOT NULL DEFAULT 0, recovery_key_id TEXT
);
INSERT INTO hive_runtime(singleton,installation_id,vault_id) VALUES(1,lower(hex(randomblob(16))),lower(hex(randomblob(16))));

CREATE TABLE provider_keys (
    id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL,
    private_owner TEXT REFERENCES agents(id), version INTEGER NOT NULL CHECK(version>0),
    revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1)),
    ciphertext TEXT, operation_id TEXT NOT NULL, recovery_key_id TEXT NOT NULL,
    CHECK(revoked OR ciphertext IS NOT NULL)
);
CREATE TABLE provider_connections (
    id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL,
    provider TEXT NOT NULL CHECK(provider IN ('claude','openai')), base_url TEXT NOT NULL,
    enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
    revision INTEGER NOT NULL, destination_revision INTEGER NOT NULL,
    shared_key_id TEXT REFERENCES provider_keys(id)
);
CREATE TABLE provider_grants (
    key_id TEXT NOT NULL REFERENCES provider_keys(id), agent_id TEXT NOT NULL REFERENCES agents(id),
    PRIMARY KEY(key_id,agent_id)
);
CREATE TABLE provider_approvals (
    key_id TEXT NOT NULL REFERENCES provider_keys(id),
    connection_id TEXT NOT NULL REFERENCES provider_connections(id) ON DELETE CASCADE,
    destination_revision INTEGER NOT NULL,
    PRIMARY KEY(key_id,connection_id)
);
CREATE TABLE agent_bindings (
    agent_id TEXT PRIMARY KEY NOT NULL REFERENCES agents(id),
    connection_id TEXT NOT NULL REFERENCES provider_connections(id),
    key_id TEXT NOT NULL REFERENCES provider_keys(id), destination_revision INTEGER NOT NULL,
    model TEXT NOT NULL, effort TEXT, max_turns INTEGER NOT NULL CHECK(max_turns>0),
    seconds INTEGER NOT NULL CHECK(seconds>0), budget REAL NOT NULL CHECK(budget>0),
    enabled INTEGER NOT NULL CHECK(enabled IN (0,1)), levels TEXT NOT NULL CHECK(json_type(levels)='array')
);
CREATE TABLE provider_writes (
    operation_id TEXT PRIMARY KEY NOT NULL, revision INTEGER NOT NULL,
    intent BLOB NOT NULL, status TEXT NOT NULL
);
CREATE TABLE runtime_attempts (
    id TEXT PRIMARY KEY NOT NULL, installation_id TEXT NOT NULL,
    agent_id TEXT NOT NULL REFERENCES agents(id), ticket_key TEXT NOT NULL REFERENCES tickets(ticket_key),
    action_id TEXT NOT NULL, action_kind TEXT NOT NULL, claim_id TEXT NOT NULL, slot INTEGER NOT NULL,
    status TEXT NOT NULL, reason TEXT NOT NULL, operation_id TEXT NOT NULL UNIQUE,
    started_at INTEGER NOT NULL, lease_until INTEGER NOT NULL, token_digest BLOB UNIQUE,
    runner_instance TEXT, config TEXT NOT NULL CHECK(json_valid(config)), tool TEXT,
    sequence INTEGER NOT NULL DEFAULT 0, generation INTEGER NOT NULL, cancel_generation INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX one_active_launch ON runtime_attempts(claim_id)
 WHERE status IN ('starting','running','cancelling','uncertain');
CREATE TABLE runtime_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, attempt_id TEXT NOT NULL REFERENCES runtime_attempts(id),
    kind TEXT NOT NULL, at INTEGER NOT NULL, detail TEXT NOT NULL CHECK(json_valid(detail))
);
CREATE TABLE change_log (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, subject TEXT NOT NULL
);
CREATE TRIGGER log_provider_keys_insert AFTER INSERT ON provider_keys BEGIN
    INSERT INTO change_log(kind,subject) VALUES('provider_keys.insert',NEW.id);
END;
CREATE TRIGGER log_provider_keys_update AFTER UPDATE ON provider_keys BEGIN
    INSERT INTO change_log(kind,subject) VALUES('provider_keys.update',NEW.id);
END;
CREATE TRIGGER log_provider_connections_insert AFTER INSERT ON provider_connections BEGIN
    INSERT INTO change_log(kind,subject) VALUES('provider_connections.insert',NEW.id);
END;
CREATE TRIGGER log_provider_connections_update AFTER UPDATE ON provider_connections BEGIN
    INSERT INTO change_log(kind,subject) VALUES('provider_connections.update',NEW.id);
END;
CREATE TRIGGER log_provider_connections_delete AFTER DELETE ON provider_connections BEGIN
    INSERT INTO change_log(kind,subject) VALUES('provider_connections.delete',OLD.id);
END;
CREATE TRIGGER log_provider_grants_insert AFTER INSERT ON provider_grants BEGIN
    INSERT INTO change_log(kind,subject) VALUES('provider_grants.insert',NEW.key_id);
END;
CREATE TRIGGER log_provider_grants_delete AFTER DELETE ON provider_grants BEGIN
    INSERT INTO change_log(kind,subject) VALUES('provider_grants.delete',OLD.key_id);
END;
CREATE TRIGGER log_provider_approvals_insert AFTER INSERT ON provider_approvals BEGIN
    INSERT INTO change_log(kind,subject) VALUES('provider_approvals.insert',NEW.key_id);
END;
CREATE TRIGGER log_provider_approvals_update AFTER UPDATE ON provider_approvals BEGIN
    INSERT INTO change_log(kind,subject) VALUES('provider_approvals.update',NEW.key_id);
END;
CREATE TRIGGER log_provider_approvals_delete AFTER DELETE ON provider_approvals BEGIN
    INSERT INTO change_log(kind,subject) VALUES('provider_approvals.delete',OLD.key_id);
END;
CREATE TRIGGER log_agent_bindings_insert AFTER INSERT ON agent_bindings BEGIN
    INSERT INTO change_log(kind,subject) VALUES('agent_bindings.insert',NEW.agent_id);
END;
CREATE TRIGGER log_agent_bindings_update AFTER UPDATE ON agent_bindings BEGIN
    INSERT INTO change_log(kind,subject) VALUES('agent_bindings.update',NEW.agent_id);
END;
CREATE TRIGGER log_agent_bindings_delete AFTER DELETE ON agent_bindings BEGIN
    INSERT INTO change_log(kind,subject) VALUES('agent_bindings.delete',OLD.agent_id);
END;
CREATE TRIGGER log_runtime_attempts_insert AFTER INSERT ON runtime_attempts BEGIN
    INSERT INTO change_log(kind,subject) VALUES('runtime_attempts.insert',NEW.id);
END;
CREATE TRIGGER log_runtime_attempts_update AFTER UPDATE ON runtime_attempts BEGIN
    INSERT INTO change_log(kind,subject) VALUES('runtime_attempts.update',NEW.id);
END;
CREATE TRIGGER log_runtime_events_insert AFTER INSERT ON runtime_events BEGIN
    INSERT INTO change_log(kind,subject) VALUES('runtime_events.insert',NEW.attempt_id);
END;
CREATE TRIGGER log_ticket_actions_insert AFTER INSERT ON ticket_actions BEGIN
    INSERT INTO change_log(kind,subject) VALUES('ticket_actions.insert',NEW.ticket_id);
END;
CREATE TRIGGER log_ticket_actions_update AFTER UPDATE ON ticket_actions BEGIN
    INSERT INTO change_log(kind,subject) VALUES('ticket_actions.update',NEW.ticket_id);
END;
CREATE TRIGGER log_ticket_actions_delete AFTER DELETE ON ticket_actions BEGIN
    INSERT INTO change_log(kind,subject) VALUES('ticket_actions.delete',OLD.ticket_id);
END;
CREATE TRIGGER log_ticket_receipts_insert AFTER INSERT ON ticket_receipts BEGIN
    INSERT INTO change_log(kind,subject) VALUES('ticket_receipts.insert',NEW.operation_id);
END;
CREATE TRIGGER log_agents_insert AFTER INSERT ON agents BEGIN
    INSERT INTO change_log(kind,subject) VALUES('agents.insert',NEW.id);
END;
CREATE TRIGGER log_agents_update AFTER UPDATE ON agents BEGIN
    INSERT INTO change_log(kind,subject) VALUES('agents.update',NEW.id);
END;
CREATE TRIGGER log_credentials_insert AFTER INSERT ON credentials BEGIN
    INSERT INTO change_log(kind,subject) VALUES('credentials.insert',NEW.credential_id);
END;
CREATE TRIGGER log_credentials_update AFTER UPDATE ON credentials BEGIN
    INSERT INTO change_log(kind,subject) VALUES('credentials.update',NEW.credential_id);
END;
CREATE TRIGGER log_agent_credentials_insert AFTER INSERT ON agent_credentials BEGIN
    INSERT INTO change_log(kind,subject) VALUES('agent_credentials.insert',NEW.credential_id);
END;
CREATE TRIGGER log_agent_credentials_update AFTER UPDATE ON agent_credentials BEGIN
    INSERT INTO change_log(kind,subject) VALUES('agent_credentials.update',NEW.credential_id);
END;

CREATE TABLE provider_versions (
    key_id TEXT NOT NULL REFERENCES provider_keys(id),
    version INTEGER NOT NULL, operation_id TEXT NOT NULL UNIQUE,
    recovery_key_id TEXT NOT NULL, retired INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(key_id,version)
);
CREATE TRIGGER key_version_created AFTER INSERT ON provider_keys BEGIN
    INSERT INTO provider_versions(key_id,version,operation_id,recovery_key_id)
    VALUES(NEW.id,NEW.version,NEW.operation_id,NEW.recovery_key_id);
END;
CREATE TRIGGER key_version_retired AFTER UPDATE OF version,revoked ON provider_keys BEGIN
    UPDATE provider_versions SET retired=1 WHERE key_id=OLD.id AND version=OLD.version;
    INSERT INTO provider_versions(key_id,version,operation_id,recovery_key_id)
    SELECT NEW.id,NEW.version,NEW.operation_id,NEW.recovery_key_id WHERE NEW.version<>OLD.version;
END;
CREATE TABLE model_capabilities (
    connection_id TEXT NOT NULL REFERENCES provider_connections(id) ON DELETE CASCADE,
    destination_revision INTEGER NOT NULL, model TEXT NOT NULL,
    levels TEXT NOT NULL CHECK(json_type(levels)='array'),
    PRIMARY KEY(connection_id,destination_revision,model)
);
CREATE TRIGGER model_admission AFTER INSERT ON model_capabilities BEGIN
    INSERT INTO change_log(kind,subject) VALUES('capabilities.insert',NEW.connection_id);
END;
CREATE TRIGGER model_refresh AFTER UPDATE ON model_capabilities BEGIN
    INSERT INTO change_log(kind,subject) VALUES('capabilities.update',NEW.connection_id);
END;
