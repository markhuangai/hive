CREATE TABLE owners (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    owner_id TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE TABLE enrollment_codes (
    digest BLOB PRIMARY KEY,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
);
CREATE TABLE credentials (
    credential_id TEXT PRIMARY KEY,
    operation_id TEXT NOT NULL UNIQUE,
    owner_id TEXT NOT NULL REFERENCES owners(owner_id),
    digest BLOB NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    revoked_at INTEGER
);
CREATE UNIQUE INDEX one_active_credential ON credentials(owner_id) WHERE revoked_at IS NULL;
