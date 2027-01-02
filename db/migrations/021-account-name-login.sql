-- Account Name (users.label) becomes an optional, case-insensitive unique
-- login ID in addition to email.
--
-- Normalize whitespace and resolve any labels that cannot be login IDs:
--   * '@' is reserved for email login IDs
--   * duplicate names (case-insensitively) keep one account and clear the rest
-- Affected accounts can still log in with email and choose a new unique name
-- in Settings.
UPDATE users SET label = trim(label) WHERE label <> '';
UPDATE users SET label = '' WHERE instr(label, '@') > 0;
UPDATE users SET label = ''
WHERE label <> ''
  AND fingerprint NOT IN (
    SELECT MIN(fingerprint) FROM users WHERE label <> '' GROUP BY lower(label)
  );

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_label_lower
    ON users(lower(label))
    WHERE label <> '';

INSERT OR IGNORE INTO migrations (migration_number, migration_name)
VALUES (021, '021-account-name-login');
