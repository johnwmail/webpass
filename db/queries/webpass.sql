-- name: CreateUser :exec
INSERT INTO users (fingerprint, password_hash, public_key, gpg_id, session_version, email, encrypted_private_key, wrapped_dek, label)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);

-- name: GetUser :one
SELECT * FROM users WHERE fingerprint = ?;

-- name: GetUserByEmail :one
SELECT * FROM users
WHERE email <> '' AND lower(email) = lower(?);

-- name: GetUserByLabel :one
SELECT * FROM users
WHERE label <> '' AND lower(label) = lower(?);

-- name: ListEntries :many
SELECT id, fingerprint, path, created, updated
FROM entries
WHERE fingerprint = ?
ORDER BY path;

-- name: GetEntry :one
SELECT * FROM entries
WHERE fingerprint = ? AND path = ?;

-- name: UpsertEntry :exec
INSERT INTO entries (fingerprint, path, content, created, updated)
VALUES (?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
ON CONFLICT (fingerprint, path) DO UPDATE
SET content = excluded.content,
    updated = CURRENT_TIMESTAMP;

-- name: DeleteEntry :exec
DELETE FROM entries
WHERE fingerprint = ? AND path = ?;

-- name: MoveEntry :exec
UPDATE entries
SET path = ?, updated = CURRENT_TIMESTAMP
WHERE fingerprint = ? AND path = ?;

-- name: DeleteUser :exec
DELETE FROM users WHERE fingerprint = ?;

-- name: UpdateUserGpgID :exec
UPDATE users
SET gpg_id = ?
WHERE fingerprint = ?;

-- name: UpdateUserTOTP :exec
UPDATE users
SET totp_secret = ?, totp_enabled = ?, last_totp_step = ?
WHERE fingerprint = ?;

-- name: UpdatePassword :exec
UPDATE users
SET password_hash = ?
WHERE fingerprint = ?;

-- name: UpdateUserWrappedDek :exec
UPDATE users
SET wrapped_dek = ?
WHERE fingerprint = ?;

-- name: UpdateUserPrivateKey :exec
UPDATE users
SET encrypted_private_key = ?
WHERE fingerprint = ?;

-- name: UpdateUserSettings :exec
UPDATE users
SET label = ?,
    sign_entries = ?,
    strict_signing = ?,
    policy_version = ?,
    policy_strict = ?
WHERE fingerprint = ?;

-- name: ListEntriesContent :many
SELECT * FROM entries
WHERE fingerprint = ?
ORDER BY path;

-- name: UpdateLoginTime :exec
UPDATE users
SET login_time = CURRENT_TIMESTAMP, last_activity = CURRENT_TIMESTAMP
WHERE fingerprint = ?;

-- name: UpdateLastActivity :exec
UPDATE users
SET last_activity = CURRENT_TIMESTAMP
WHERE fingerprint = ?;

-- name: GetSessionInfo :one
SELECT login_time, last_activity, session_version FROM users
WHERE fingerprint = ?;

-- name: BumpSessionVersion :exec
UPDATE users
SET session_version = session_version + 1
WHERE fingerprint = ?;

-- name: UpdateLastTOTPStep :exec
UPDATE users
SET last_totp_step = ?
WHERE fingerprint = ?;

-- name: ClaimTOTPStep :execrows
-- Atomically records an accepted TOTP step. Zero rows affected means the step
-- (or a later one) was already used, i.e. a replay or a concurrent request.
UPDATE users
SET last_totp_step = sqlc.arg(step)
WHERE fingerprint = sqlc.arg(fingerprint) AND last_totp_step < sqlc.arg(step);
