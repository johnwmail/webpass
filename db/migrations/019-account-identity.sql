-- Account identity and zero-client-storage data.
--
-- email is the human login ID (unique, case-insensitive); the PGP key
-- fingerprint remains the account/key identity used by the API and Git sync.
--
-- encrypted_private_key holds the client-side, passphrase-protected (Argon2id)
-- armored PGP private key. The browser keeps it in memory only and fetches it
-- again after a reload; the server never sees the PGP passphrase.
--
-- label/signing/policy fields are account settings that used to live in the
-- browser's IndexedDB. They are now returned by GET /api/session so a fresh
-- browser can restore them without local persistence.

ALTER TABLE users ADD COLUMN email TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN encrypted_private_key TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN label TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN sign_entries INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN strict_signing INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN policy_version INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN policy_strict INTEGER NOT NULL DEFAULT 0;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower
    ON users(lower(email))
    WHERE email <> '';

INSERT OR IGNORE INTO migrations (migration_number, migration_name)
VALUES (019, '019-account-identity');
