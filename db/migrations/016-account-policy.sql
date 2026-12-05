-- Account-wide policy (currently: strict entry signing on all devices).
--
-- The server stores an opaque, client-signed blob (OpenPGP cleartext
-- signature made with the account's private key). It can neither read a
-- secret from it nor forge one; clients verify the signature against the
-- account public key. `version` only ever increases, so the server cannot be
-- used to roll a policy back. No FK: the row is purged when the account is
-- deleted.

CREATE TABLE IF NOT EXISTS account_policy (
    fingerprint TEXT PRIMARY KEY,
    version     INTEGER NOT NULL,
    policy      TEXT NOT NULL,
    updated_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT OR IGNORE INTO migrations (migration_number, migration_name)
VALUES (016, '016-account-policy');
