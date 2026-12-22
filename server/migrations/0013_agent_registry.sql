-- Secret material stays outside attempt snapshots, operation receipts and change data.
CREATE TABLE registry_state (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    revision INTEGER NOT NULL,
    key_hash BLOB
);
INSERT INTO registry_state VALUES (1,0,NULL);
CREATE TABLE registry_writes (
    operation_id TEXT PRIMARY KEY,
    revision INTEGER UNIQUE
);
CREATE TABLE registry_secrets (
    id TEXT PRIMARY KEY,
    name TEXT UNIQUE NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('string','file')),
    version INTEGER NOT NULL,
    ciphertext BLOB
);
CREATE TABLE registry_connections (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    url TEXT NOT NULL,
    auth TEXT NOT NULL,
    encrypted BLOB,
    enabled INTEGER NOT NULL DEFAULT 1,
    stale INTEGER NOT NULL DEFAULT 0,
    generation INTEGER NOT NULL DEFAULT 1,
    catalog TEXT NOT NULL CHECK(json_type(catalog)='array')
);
CREATE TABLE registry_profiles (
    agent_id TEXT PRIMARY KEY REFERENCES agents(id),
    revision INTEGER NOT NULL,
    profile TEXT NOT NULL CHECK(json_type(profile)='object')
);
CREATE TABLE registry_calls (
    operation_id TEXT PRIMARY KEY,
    attempt_id TEXT NOT NULL REFERENCES runtime_attempts(id),
    connection_id TEXT NOT NULL REFERENCES registry_connections(id),
    input_digest BLOB NOT NULL,
    duration_ms INTEGER,
    status TEXT NOT NULL CHECK(status IN ('admitted','confirmed','uncertain','denied'))
);
CREATE INDEX registry_calls_attempt ON registry_calls(attempt_id);
-- A restored company retains the catalog for review but inherits no agent grants.
CREATE TRIGGER registry_pause AFTER UPDATE OF paused ON hive_runtime WHEN NEW.paused=1 BEGIN
    DELETE FROM registry_profiles;
    UPDATE registry_connections SET enabled=0,stale=1,generation=generation+1;
    UPDATE registry_state SET revision=revision+1;
    UPDATE registry_calls SET status='uncertain' WHERE status='admitted';
END;

-- Source reports carry identifiers only. A rollback cannot reuse a credential
-- that was rotated or withdrawn after the backup.
CREATE TRIGGER registry_secret_change AFTER UPDATE OF ciphertext ON registry_secrets BEGIN
    INSERT INTO change_log(kind,subject) VALUES('registry.secret',NEW.id);
END;
CREATE TRIGGER registry_connection_change AFTER UPDATE OF encrypted,catalog,enabled ON registry_connections
WHEN NEW.encrypted IS NOT OLD.encrypted OR NEW.catalog<>OLD.catalog
    OR (NEW.enabled<>OLD.enabled AND NOT EXISTS(SELECT 1 FROM hive_runtime WHERE paused)) BEGIN
    INSERT INTO change_log(kind,subject) VALUES('registry.connection',NEW.id);
END;
