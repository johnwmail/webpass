-- name: UpsertGitConfig :exec
INSERT INTO git_config (fingerprint, repo_url, branch, encrypted_pat, encrypted_ssh_key, auth_type, updated_at)
VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
ON CONFLICT (fingerprint) DO UPDATE
SET repo_url = excluded.repo_url,
    branch = excluded.branch,
    encrypted_pat = excluded.encrypted_pat,
    encrypted_ssh_key = excluded.encrypted_ssh_key,
    auth_type = excluded.auth_type,
    updated_at = CURRENT_TIMESTAMP;

-- name: GetGitConfig :one
SELECT * FROM git_config WHERE fingerprint = ?;

-- name: UpdateGitEncryptedPat :exec
UPDATE git_config
SET encrypted_pat = ?, updated_at = CURRENT_TIMESTAMP
WHERE fingerprint = ?;

-- name: DeleteGitConfig :exec
DELETE FROM git_config WHERE fingerprint = ?;

-- name: UpdateGitSyncState :exec
UPDATE git_config
SET last_synced_commit = ?, last_synced_entries_hash = ?, updated_at = CURRENT_TIMESTAMP
WHERE fingerprint = ?;

-- name: ListGitSyncBase :many
SELECT path, content_hash FROM git_sync_base WHERE fingerprint = ? ORDER BY path;

-- name: DeleteGitSyncBase :exec
DELETE FROM git_sync_base WHERE fingerprint = ?;

-- name: UpsertGitSyncBase :exec
INSERT INTO git_sync_base (fingerprint, path, content_hash)
VALUES (?, ?, ?)
ON CONFLICT (fingerprint, path) DO UPDATE
SET content_hash = excluded.content_hash;

-- name: LogGitSync :exec
INSERT INTO git_sync_log (fingerprint, operation, status, message, entries_changed)
VALUES (?, ?, ?, ?, ?);

-- name: ListGitSyncLog :many
SELECT * FROM git_sync_log
WHERE fingerprint = ?
ORDER BY created_at DESC
LIMIT 50;

-- name: GetGitSyncStatus :one
SELECT
    gc.fingerprint,
    gc.repo_url,
    gc.branch,
    gc.auth_type,
    gc.encrypted_pat,
    gc.encrypted_ssh_key,
    gc.created_at as config_created_at,
    (SELECT COUNT(*) FROM git_sync_log WHERE fingerprint = gc.fingerprint AND status = 'success') as success_count,
    (SELECT COUNT(*) FROM git_sync_log WHERE fingerprint = gc.fingerprint AND status = 'failed') as failed_count
FROM git_config gc
WHERE gc.fingerprint = ?;

-- name: UpsertKnownHost :exec
INSERT INTO git_known_hosts (fingerprint, hostname, host_key_fingerprint)
VALUES (?, ?, ?)
ON CONFLICT (fingerprint, hostname) DO UPDATE
SET host_key_fingerprint = excluded.host_key_fingerprint,
    created_at = CURRENT_TIMESTAMP;

-- name: GetKnownHost :one
SELECT * FROM git_known_hosts WHERE fingerprint = ? AND hostname = ?;

-- name: DeleteKnownHost :exec
DELETE FROM git_known_hosts WHERE fingerprint = ? AND hostname = ?;

-- name: ListKnownHosts :many
SELECT * FROM git_known_hosts WHERE fingerprint = ? ORDER BY hostname;
