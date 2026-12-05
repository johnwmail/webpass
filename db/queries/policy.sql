-- name: GetAccountPolicy :one
SELECT * FROM account_policy WHERE fingerprint = ?;

-- Only replaces the stored policy when the version increases; zero rows
-- affected means the version was not newer.
-- name: UpsertAccountPolicy :execrows
INSERT INTO account_policy (fingerprint, version, policy)
VALUES (?, ?, ?)
ON CONFLICT(fingerprint) DO UPDATE SET
    version = excluded.version,
    policy = excluded.policy,
    updated_at = CURRENT_TIMESTAMP
WHERE excluded.version > account_policy.version;

-- name: DeleteAccountPolicy :exec
DELETE FROM account_policy WHERE fingerprint = ?;
