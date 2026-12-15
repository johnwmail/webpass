-- Git sync safety: remember which remote commit and entry snapshot we last
-- synced. Push and pull compare the current remote tip and entry hashes against
-- these to refuse overwriting changes made elsewhere unless the caller opts in
-- to forcing the operation.

ALTER TABLE git_config ADD COLUMN last_synced_commit TEXT NOT NULL DEFAULT '';
ALTER TABLE git_config ADD COLUMN last_synced_entries_hash TEXT NOT NULL DEFAULT '';

INSERT OR IGNORE INTO migrations (migration_number, migration_name)
VALUES (017, '017-git-sync-safety');
