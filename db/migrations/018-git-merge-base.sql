-- Per-path snapshot of the last synced state, used for 3-way merge.
-- Only the ciphertext hash is stored; the server never needs to decrypt entries.

CREATE TABLE IF NOT EXISTS git_sync_base (
    fingerprint  TEXT NOT NULL REFERENCES users(fingerprint) ON DELETE CASCADE,
    path         TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    PRIMARY KEY (fingerprint, path)
);

INSERT OR IGNORE INTO migrations (migration_number, migration_name)
VALUES (018, '018-git-merge-base');
