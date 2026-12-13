CREATE TABLE credential_mint_cancellations (
    owner_id TEXT NOT NULL REFERENCES owners(owner_id),
    subject_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (owner_id, subject_id, operation_id)
);
