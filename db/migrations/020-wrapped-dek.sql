-- LUKS-like master key (DEK) wrapped with the login password.
--
-- The random account data encryption key (DEK) is encrypted client-side with
-- a key derived from the login password (PBKDF2-SHA256 600k, AES-256-GCM) and
-- stored here. The DEK seals the sensitive blobs in the database (entries,
-- wrapped PGP private key, git credentials). The server never sees the DEK or
-- the login password in plaintext beyond the authentication request.

ALTER TABLE users ADD COLUMN wrapped_dek TEXT NOT NULL DEFAULT '';

INSERT OR IGNORE INTO migrations (migration_number, migration_name)
VALUES (020, '020-wrapped-dek');
