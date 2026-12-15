ALTER TABLE provider_connections ADD COLUMN protocol TEXT NOT NULL DEFAULT 'chat_completions'
    CHECK(protocol IN ('messages','responses','chat_completions'));
UPDATE provider_connections SET protocol='messages' WHERE provider='claude';

ALTER TABLE agent_bindings ADD COLUMN harness TEXT CHECK(harness IN ('claude','codex'));
-- A sandbox grant never authorizes native tools, even for an already active profile.
UPDATE agent_bindings SET enabled=0, harness=CASE WHEN connection_id IN
    (SELECT id FROM provider_connections WHERE protocol='messages') THEN 'claude' END;
ALTER TABLE tool_policies ADD COLUMN native_allowed INTEGER NOT NULL DEFAULT 0
    CHECK(native_allowed IN (0,1));

UPDATE runtime_attempts SET token_digest=NULL,
    status=CASE WHEN tool IS NOT NULL THEN 'completed' WHEN runner_instance IS NULL THEN 'failed' ELSE 'uncertain' END,
    reason=CASE WHEN tool IS NOT NULL THEN 'tool-committed' WHEN runner_instance IS NULL THEN 'not-started' ELSE 'runtime-upgraded' END
    WHERE status IN ('starting','running','cancelling');
UPDATE remote_runners SET instance=NULL,lease_until=0,capacity=0,epoch=epoch+1;

ALTER TABLE remote_runners ADD COLUMN harness TEXT CHECK(harness IN ('claude','codex'));
ALTER TABLE remote_runners ADD COLUMN cli_version TEXT;
ALTER TABLE remote_runners ADD COLUMN build_revision TEXT;
ALTER TABLE remote_runners ADD COLUMN protocol_version INTEGER;
ALTER TABLE remote_runners ADD COLUMN compatible INTEGER NOT NULL DEFAULT 0 CHECK(compatible IN (0,1));
ALTER TABLE remote_runners ADD COLUMN occupied INTEGER NOT NULL DEFAULT 0 CHECK(occupied BETWEEN 0 AND 256);
ALTER TABLE remote_runners ADD COLUMN quarantined INTEGER NOT NULL DEFAULT 0 CHECK(quarantined BETWEEN 0 AND 256);

CREATE TABLE model_catalogs (
    connection_id TEXT NOT NULL REFERENCES provider_connections(id) ON DELETE CASCADE,
    key_id TEXT NOT NULL REFERENCES provider_keys(id) ON DELETE CASCADE,
    destination_revision INTEGER NOT NULL,
    protocol TEXT NOT NULL CHECK(protocol IN ('messages','responses')),
    key_version INTEGER NOT NULL,
    operation_id TEXT NOT NULL,
    models TEXT NOT NULL DEFAULT '[]' CHECK(json_type(models)='array'),
    stale_reason TEXT DEFAULT 'refresh-interrupted',
    stale INTEGER NOT NULL DEFAULT 1 CHECK(stale IN (0,1)),
    PRIMARY KEY(connection_id,key_id)
);
CREATE TRIGGER catalog_key_change AFTER UPDATE OF version,revoked ON provider_keys
WHEN NEW.version<>OLD.version OR NEW.revoked BEGIN
    DELETE FROM model_catalogs WHERE key_id=NEW.id;
END;
CREATE TRIGGER catalog_destination_change AFTER UPDATE ON provider_connections
WHEN NEW.destination_revision<>OLD.destination_revision OR NEW.protocol<>OLD.protocol BEGIN
    DELETE FROM model_catalogs WHERE connection_id=NEW.id;
END;

CREATE TABLE environment_secrets (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    private_owner TEXT CHECK(private_owner IS NULL),
    version INTEGER NOT NULL CHECK(version>0),
    revoked INTEGER NOT NULL DEFAULT 0 CHECK(revoked IN (0,1)),
    ciphertext TEXT,
    operation_id TEXT NOT NULL,
    recovery_key_id TEXT NOT NULL,
    CHECK((ciphertext IS NULL)=revoked)
);
CREATE TABLE environment_grants (
    agent_id TEXT NOT NULL REFERENCES agents(id),
    runner_id TEXT NOT NULL REFERENCES remote_runners(id),
    secret_id TEXT NOT NULL REFERENCES environment_secrets(id),
    variable TEXT NOT NULL,
    revision INTEGER NOT NULL,
    PRIMARY KEY(agent_id,variable)
);
CREATE TRIGGER environment_rotation AFTER UPDATE ON environment_secrets BEGIN
    UPDATE runtime_attempts SET status='cancelling',lease_until=min(lease_until,unixepoch()),token_digest=NULL,reason='environment-changed',
        cancel_generation=cancel_generation+1 WHERE status IN ('starting','running') AND EXISTS(
        SELECT 1 FROM environment_grants g WHERE g.secret_id=NEW.id
        AND g.agent_id=runtime_attempts.agent_id AND g.runner_id=runtime_attempts.runner_id);
    DELETE FROM environment_grants WHERE secret_id=NEW.id AND NEW.revoked;
    INSERT INTO change_log(kind,subject) VALUES('environment.update',NEW.id);
END;
CREATE TRIGGER environment_removal AFTER DELETE ON environment_grants BEGIN
    UPDATE runtime_attempts SET status='cancelling',lease_until=min(lease_until,unixepoch()),token_digest=NULL,reason='environment-removed',
        cancel_generation=cancel_generation+1 WHERE status IN ('starting','running')
        AND runner_id=OLD.runner_id AND agent_id=OLD.agent_id;
    INSERT INTO change_log(kind,subject) VALUES('environment.removed',OLD.secret_id);
END;

CREATE TABLE work_progress (
    ticket_id TEXT PRIMARY KEY NOT NULL REFERENCES tickets(id),
    agent_id TEXT NOT NULL REFERENCES agents(id),
    operation_id TEXT NOT NULL,
    data TEXT NOT NULL CHECK(json_type(data)='object')
);
