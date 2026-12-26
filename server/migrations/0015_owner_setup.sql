-- Null intents identify receipts predating safe MCP replays.
ALTER TABLE registry_writes ADD COLUMN intent BLOB;
ALTER TABLE registry_writes ADD COLUMN refresh_failed INTEGER NOT NULL DEFAULT 0
    CHECK(refresh_failed IN (0,1) AND (refresh_failed=0 OR revision IS NOT NULL));
ALTER TABLE registry_writes ADD COLUMN pending INTEGER NOT NULL DEFAULT 0
    CHECK(pending IN (0,1) AND (pending=0 OR (intent IS NOT NULL AND revision IS NULL)));
ALTER TABLE provider_writes ADD COLUMN connection_id TEXT;

-- A share is never a worker secret. Its sealed value includes the complete destination.
CREATE TABLE provider_shares (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL REFERENCES owners(owner_id),
    encrypted BLOB NOT NULL,
    expires_at INTEGER NOT NULL,
    reservation TEXT UNIQUE REFERENCES portable_pending(operation_id) ON DELETE CASCADE
);
-- Retain the operation even after revocation, expiry, restore or consumption.
-- A replay can only return the original live share, never reissue it.
CREATE TABLE provider_share_operations (
    owner_id TEXT NOT NULL REFERENCES owners(owner_id),
    operation_id TEXT NOT NULL,
    share_id TEXT NOT NULL UNIQUE,
    PRIMARY KEY(owner_id, operation_id)
);
CREATE INDEX runtime_change_seq ON change_log(seq)
    WHERE kind IN ('runtime_attempts.insert','runtime_attempts.update');

CREATE TRIGGER setup_pause AFTER UPDATE OF paused ON hive_runtime WHEN NEW.paused=1 BEGIN
    UPDATE registry_writes SET pending=0 WHERE pending=1;
    DELETE FROM provider_shares;
END;
