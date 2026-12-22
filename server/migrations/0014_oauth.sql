-- oauth-provider-sqlite 0.1.4 SCHEMA (Apache-2.0). Keep the reference schema
-- identical for both fresh installations and the offline backup verifier.
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  registration TEXT NOT NULL CHECK (registration IN ('dynamic', 'metadata_document')),
  name TEXT NOT NULL,
  client_uri TEXT,
  redirect_uris TEXT NOT NULL,
  secret_hash TEXT,
  metadata_fetched_at INTEGER,
  created_at INTEGER NOT NULL,
  last_connected_at INTEGER
);
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  client_id TEXT NOT NULL REFERENCES oauth_clients (client_id) ON DELETE CASCADE,
  subject TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS oauth_codes_subject ON oauth_codes (subject, client_id);
CREATE TABLE IF NOT EXISTS oauth_families (
  family_id TEXT PRIMARY KEY,
  revoked_at INTEGER
);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  family_id TEXT NOT NULL,
  code_hash TEXT,
  client_id TEXT NOT NULL REFERENCES oauth_clients (client_id) ON DELETE CASCADE,
  subject TEXT NOT NULL,
  access_hash TEXT NOT NULL UNIQUE,
  refresh_hash TEXT NOT NULL UNIQUE,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  access_expires_at INTEGER NOT NULL,
  refresh_expires_at INTEGER NOT NULL,
  refreshed_at INTEGER,
  revoked_at INTEGER,
  last_used_at INTEGER
);
CREATE INDEX IF NOT EXISTS oauth_tokens_family ON oauth_tokens (family_id);
CREATE INDEX IF NOT EXISTS oauth_tokens_code ON oauth_tokens (code_hash);
CREATE INDEX IF NOT EXISTS oauth_tokens_subject ON oauth_tokens (subject, client_id);

-- Encrypt authorization details and upstream refresh tokens using the server vault.
CREATE TABLE oauth_pending (
    state_hash BLOB PRIMARY KEY,
    owner_id TEXT NOT NULL,
    session_hash BLOB NOT NULL,
    revision INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    encrypted BLOB NOT NULL
);
CREATE TABLE oauth_grants (
    id TEXT PRIMARY KEY,
    resource TEXT NOT NULL,
    connection_id TEXT UNIQUE REFERENCES registry_connections(id) ON DELETE CASCADE,
    expires_at INTEGER DEFAULT (unixepoch()+600),
    encrypted BLOB NOT NULL,
    CHECK ((connection_id IS NULL) = (expires_at IS NOT NULL))
);

-- A recovery must disconnect every client, including codes not yet redeemed.
CREATE TRIGGER oauth_recovery AFTER UPDATE OF paused ON hive_runtime WHEN NEW.paused=1 BEGIN
    DELETE FROM oauth_clients;
    DELETE FROM oauth_families;
    DELETE FROM oauth_pending;
    DELETE FROM oauth_grants;
END;
