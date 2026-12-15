package srv

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"sort"
	"time"

	"github.com/go-git/go-git/v5"
	gitconfig "github.com/go-git/go-git/v5/config"
	"github.com/go-git/go-git/v5/plumbing"
	"github.com/go-git/go-git/v5/plumbing/object"
	"github.com/go-git/go-git/v5/plumbing/transport"

	"github.com/johnwmail/webpass/db/dbgen"
)

// MergeSide describes one encrypted version of a conflicting entry.
// Content is base64 ciphertext; the client decrypts it only on demand.
type MergeSide struct {
	Size      int    `json:"size"`
	UpdatedAt string `json:"updated_at,omitempty"`
	Content   string `json:"content"`
}

// MergeConflict describes a single path that changed on both sides.
type MergeConflict struct {
	Path   string     `json:"path"`
	Reason string     `json:"reason"`
	Local  *MergeSide `json:"local,omitempty"`
	Remote *MergeSide `json:"remote,omitempty"`
}

// MergeConflictError means resolving the merge needs the user to pick a side
// for every listed path. Nothing has been written to the DB or the remote.
type MergeConflictError struct {
	AutoMerged   int
	RemoteCommit string
	Conflicts    []MergeConflict
}

func (e *MergeConflictError) Error() string {
	return fmt.Sprintf("%d merge conflict(s)", len(e.Conflicts))
}

// MergeResult is returned by a successful merge.
type MergeResult struct {
	Status            string `json:"status"`
	Operation         string `json:"operation"`
	EntriesChanged    int    `json:"entries_changed"`
	AutoMerged        int    `json:"auto_merged"`
	ConflictsResolved int    `json:"conflicts_resolved"`
	Message           string `json:"message"`
}

type mergePlan struct {
	merged     map[string]syncEntry
	conflicts  []MergeConflict
	autoMerged int
}

func mergeSide(entry syncEntry) *MergeSide {
	side := &MergeSide{
		Size:    len(entry.content),
		Content: base64.StdEncoding.EncodeToString(entry.content),
	}
	if !entry.updated.IsZero() {
		side.UpdatedAt = entry.updated.UTC().Format(time.RFC3339)
	}
	return side
}

func syncEntryMap(entries []syncEntry) map[string]syncEntry {
	m := make(map[string]syncEntry, len(entries))
	for _, e := range entries {
		m[e.path] = e
	}
	return m
}

// planMerge performs a 3-way merge at entry granularity using only ciphertext
// hashes. Paths changed on one side are merged automatically; paths changed
// differently on both sides become conflicts.
func planMerge(base map[string]string, local, remote []syncEntry) mergePlan {
	localMap := syncEntryMap(local)
	remoteMap := syncEntryMap(remote)

	pathSet := make(map[string]struct{}, len(base)+len(localMap)+len(remoteMap))
	for p := range base {
		pathSet[p] = struct{}{}
	}
	for p := range localMap {
		pathSet[p] = struct{}{}
	}
	for p := range remoteMap {
		pathSet[p] = struct{}{}
	}
	paths := make([]string, 0, len(pathSet))
	for p := range pathSet {
		paths = append(paths, p)
	}
	sort.Strings(paths)

	plan := mergePlan{merged: make(map[string]syncEntry, len(paths))}
	for _, path := range paths {
		localEntry, hasLocal := localMap[path]
		remoteEntry, hasRemote := remoteMap[path]
		baseHash, hasBase := base[path]

		localHash := ""
		if hasLocal {
			localHash = entryContentHash(localEntry.content)
		}
		remoteHash := ""
		if hasRemote {
			remoteHash = entryContentHash(remoteEntry.content)
		}

		if hasLocal && hasRemote && localHash == remoteHash {
			plan.merged[path] = localEntry
			continue
		}
		if !hasLocal && !hasRemote {
			continue
		}

		localChanged := (!hasBase && hasLocal) || (hasBase && localHash != baseHash)
		remoteChanged := (!hasBase && hasRemote) || (hasBase && remoteHash != baseHash)

		switch {
		case localChanged && remoteChanged:
			reason := "both_modified"
			switch {
			case !hasBase:
				reason = "both_added"
			case !hasLocal:
				reason = "local_deleted_remote_modified"
			case !hasRemote:
				reason = "local_modified_remote_deleted"
			}
			conflict := MergeConflict{Path: path, Reason: reason}
			if hasLocal {
				conflict.Local = mergeSide(localEntry)
			}
			if hasRemote {
				conflict.Remote = mergeSide(remoteEntry)
			}
			plan.conflicts = append(plan.conflicts, conflict)
		case localChanged:
			// Local add/modify keeps the local content; a local delete omits
			// the path from the merged result.
			if hasLocal {
				plan.merged[path] = localEntry
			}
		case remoteChanged:
			// Remote add/modify/delete applies to the merged result.
			if hasRemote {
				plan.merged[path] = remoteEntry
			}
			plan.autoMerged++
		default:
			if hasLocal {
				plan.merged[path] = localEntry
			}
		}
	}
	return plan
}

func countEntryChanges(before, after map[string]syncEntry) int {
	changed := 0
	for path, oldEntry := range before {
		newEntry, ok := after[path]
		if !ok || entryContentHash(oldEntry.content) != entryContentHash(newEntry.content) {
			changed++
		}
	}
	for path := range after {
		if _, ok := before[path]; !ok {
			changed++
		}
	}
	return changed
}

func sortedSyncEntries(m map[string]syncEntry) []syncEntry {
	paths := make([]string, 0, len(m))
	for p := range m {
		paths = append(paths, p)
	}
	sort.Strings(paths)
	entries := make([]syncEntry, 0, len(paths))
	for _, p := range paths {
		entries = append(entries, m[p])
	}
	return entries
}

// Merge combines local entries with the remote branch using the per-path
// snapshot from the last sync. If every changed path is one-sided it pushes a
// merge commit and updates the DB. If any path needs a choice it returns
// MergeConflictError and changes nothing. resolutions maps path -> "local" or
// "remote" for the conflicting paths.
func (g *GitService) Merge(ctx context.Context, fingerprint, token string, resolutions map[string]string) (result *MergeResult, err error) {
	defer g.lockRepo(fingerprint)()
	defer func() {
		if err != nil {
			var conflict *MergeConflictError
			if !errors.As(err, &conflict) {
				g.logSyncFailure(fingerprint, "merge", token, err)
			}
		}
	}()

	for path, choice := range resolutions {
		if choice != "local" && choice != "remote" {
			return nil, fmt.Errorf("invalid resolution %q for %s", choice, path)
		}
	}

	slog.Info("[MERGE] Starting git merge", "fingerprint", fingerprint)
	config, auth, repoDir, err := g.prepareSync(ctx, fingerprint, token)
	if err != nil {
		return nil, err
	}
	defer func() {
		if err := g.cleanupRepoDir(fingerprint); err != nil {
			slog.Warn("[MERGE] cleanup failed", "fingerprint", fingerprint, "error", err)
		}
	}()

	localEntries, err := g.localSyncEntries(ctx, fingerprint)
	if err != nil {
		return nil, fmt.Errorf("list local entries: %w", err)
	}
	localMap := syncEntryMap(localEntries)

	baseRows, err := g.q.ListGitSyncBase(ctx, fingerprint)
	if err != nil {
		return nil, fmt.Errorf("list merge base: %w", err)
	}
	base := make(map[string]string, len(baseRows))
	for _, row := range baseRows {
		base[row.Path] = row.ContentHash
	}

	if err := os.MkdirAll(repoDir, 0700); err != nil {
		return nil, fmt.Errorf("create dir: %w", err)
	}

	var repo *git.Repository
	var clonedTip plumbing.Hash
	hasClonedTip := false
	remoteEntries := []syncEntry{}
	cloneErr := runWithRepoLimit(ctx, repoDir, maxRepoBytes(), func(ctx context.Context) error {
		var e error
		repo, e = git.PlainCloneContext(ctx, repoDir, false, shallowCloneOptions(config.RepoUrl, auth, config.Branch))
		return e
	})
	if errors.Is(cloneErr, errRepoTooLarge) {
		return nil, cloneErr
	}
	if cloneErr != nil {
		if !errors.Is(cloneErr, transport.ErrEmptyRemoteRepository) {
			return nil, fmt.Errorf("git clone: %w", cloneErr)
		}
		slog.Info("[MERGE] Remote empty, initializing fresh repo")
		repo, err = git.PlainInitWithOptions(repoDir, &git.PlainInitOptions{
			InitOptions: git.InitOptions{DefaultBranch: initBranch(config.Branch)},
		})
		if err != nil {
			return nil, fmt.Errorf("git init: %w", err)
		}
		if _, err := repo.CreateRemote(&gitconfig.RemoteConfig{
			Name: "origin",
			URLs: []string{config.RepoUrl},
		}); err != nil {
			return nil, fmt.Errorf("add remote: %w", err)
		}
	} else {
		if head, headErr := repo.Head(); headErr == nil {
			clonedTip = head.Hash()
			hasClonedTip = true
		}
		remoteEntries, err = collectRepoEntries(repoDir)
		if err != nil {
			return nil, fmt.Errorf("read remote entries: %w", err)
		}
	}

	remoteTip := ""
	if hasClonedTip {
		remoteTip = clonedTip.String()
	}

	plan := planMerge(base, localEntries, remoteEntries)

	// Every conflict needs an explicit resolution; otherwise report all of
	// them and leave both sides untouched.
	unresolved := false
	for _, conflict := range plan.conflicts {
		if _, ok := resolutions[conflict.Path]; !ok {
			unresolved = true
			break
		}
	}
	if unresolved {
		return nil, &MergeConflictError{
			AutoMerged:   plan.autoMerged,
			RemoteCommit: remoteTip,
			Conflicts:    plan.conflicts,
		}
	}

	remoteMap := syncEntryMap(remoteEntries)
	resolvedConflicts := 0
	for _, conflict := range plan.conflicts {
		switch resolutions[conflict.Path] {
		case "local":
			if entry, ok := localMap[conflict.Path]; ok {
				plan.merged[conflict.Path] = entry
			} else {
				delete(plan.merged, conflict.Path)
			}
		case "remote":
			if entry, ok := remoteMap[conflict.Path]; ok {
				plan.merged[conflict.Path] = entry
			} else {
				delete(plan.merged, conflict.Path)
			}
		}
		resolvedConflicts++
	}

	mergedEntries := sortedSyncEntries(plan.merged)
	mergedMap := syncEntryMap(mergedEntries)
	mergedHash := hashSyncEntries(mergedEntries)
	remoteHash := hashSyncEntries(remoteEntries)
	entriesChanged := countEntryChanges(localMap, mergedMap)

	newCommit := ""
	if mergedHash == remoteHash {
		// The remote already holds the merged entry set; just bring the local
		// DB in line without creating an empty commit.
		newCommit = remoteTip
	} else {
		if err := clearRepoWorktree(repoDir); err != nil {
			return nil, fmt.Errorf("clear worktree: %w", err)
		}
		if err := writeSyncEntries(repoDir, mergedEntries); err != nil {
			return nil, fmt.Errorf("write entries: %w", err)
		}

		user, err := g.q.GetUser(ctx, fingerprint)
		if err != nil {
			return nil, fmt.Errorf("get user: %w", err)
		}
		gpgID := fingerprint
		if user.GpgID != nil && *user.GpgID != "" {
			gpgID = *user.GpgID
		}
		if err := os.WriteFile(filepath.Join(repoDir, ".gpg-id"), []byte(gpgID), 0600); err != nil {
			return nil, fmt.Errorf("write .gpg-id: %w", err)
		}

		w, err := repo.Worktree()
		if err != nil {
			return nil, fmt.Errorf("get worktree: %w", err)
		}
		if err := w.AddWithOptions(&git.AddOptions{All: true}); err != nil {
			return nil, fmt.Errorf("git add: %w", err)
		}

		commitMsg := fmt.Sprintf("Merge: %s", time.Now().Format(time.RFC3339))
		_, commitErr := w.Commit(commitMsg, &git.CommitOptions{
			Author: &object.Signature{
				Name:  "WebPass",
				Email: "webpass@local",
				When:  time.Now(),
			},
		})
		if commitErr != nil && !errors.Is(commitErr, git.ErrEmptyCommit) {
			return nil, fmt.Errorf("git commit: %w", commitErr)
		}

		headRef, err := repo.Head()
		if err != nil {
			return nil, fmt.Errorf("get HEAD ref: %w", err)
		}
		branchName := headRef.Name().Short()
		refSpec := gitconfig.RefSpec(fmt.Sprintf("+refs/heads/%s:refs/heads/%s", branchName, branchName))
		pushOpts := &git.PushOptions{
			RemoteName: "origin",
			Auth:       auth,
			RefSpecs:   []gitconfig.RefSpec{refSpec},
			Force:      false,
		}
		if hasClonedTip {
			pushOpts.RequireRemoteRefs = []gitconfig.RefSpec{
				gitconfig.RefSpec(fmt.Sprintf("%s:refs/heads/%s", clonedTip.String(), branchName)),
			}
		}
		remote, err := repo.Remote("origin")
		if err != nil {
			return nil, fmt.Errorf("get remote: %w", err)
		}
		if pushErr := remote.PushContext(ctx, pushOpts); pushErr != nil && pushErr != git.NoErrAlreadyUpToDate {
			return nil, fmt.Errorf("git push: %w", pushErr)
		}
		newCommit = headRef.Hash().String()
	}

	if err := g.applyMergeResult(ctx, fingerprint, newCommit, mergedHash, mergedEntries); err != nil {
		return nil, fmt.Errorf("apply merge: %w", err)
	}

	msg := fmt.Sprintf("merged %d entries", len(mergedEntries))
	if resolvedConflicts > 0 {
		msg = fmt.Sprintf("merged %d entries (%d conflict(s) resolved)", len(mergedEntries), resolvedConflicts)
	}
	g.logSyncSuccess(ctx, fingerprint, "merge", msg, entriesChanged)
	slog.Info("[MERGE] Completed", "fingerprint", fingerprint, "entries", len(mergedEntries), "conflicts_resolved", resolvedConflicts)

	return &MergeResult{
		Status:            "success",
		Operation:         "merge",
		EntriesChanged:    entriesChanged,
		AutoMerged:        plan.autoMerged,
		ConflictsResolved: resolvedConflicts,
		Message:           msg,
	}, nil
}

// clearRepoWorktree removes everything except .git from the temporary clone.
func clearRepoWorktree(repoDir string) error {
	entries, err := os.ReadDir(repoDir)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if entry.Name() == ".git" {
			continue
		}
		if err := os.RemoveAll(filepath.Join(repoDir, entry.Name())); err != nil {
			return err
		}
	}
	return nil
}

// writeSyncEntries writes the merged entry set as .gpg files.
func writeSyncEntries(repoDir string, entries []syncEntry) error {
	for _, entry := range entries {
		cleanPath, err := validateEntryPath(entry.path)
		if err != nil {
			return fmt.Errorf("unsafe entry path %q: %w", entry.path, err)
		}
		target := filepath.Join(repoDir, cleanPath+".gpg")
		if err := os.MkdirAll(filepath.Dir(target), 0700); err != nil {
			return fmt.Errorf("create dir: %w", err)
		}
		if err := os.WriteFile(target, entry.content, 0600); err != nil {
			return fmt.Errorf("write entry %s: %w", entry.path, err)
		}
	}
	return nil
}

// applyMergeResult updates local entries, the last synced state and the
// per-path merge base atomically after the merge commit was pushed.
func (g *GitService) applyMergeResult(ctx context.Context, fingerprint, commit, entriesHash string, entries []syncEntry) error {
	tx, err := g.db.BeginTx(ctx, nil)
	if err != nil {
		return fmt.Errorf("begin transaction: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	qtx := g.q.WithTx(tx)

	existing, err := qtx.ListEntries(ctx, fingerprint)
	if err != nil {
		return fmt.Errorf("list entries: %w", err)
	}
	for _, entry := range existing {
		if err := qtx.DeleteEntry(ctx, dbgen.DeleteEntryParams{
			Fingerprint: fingerprint,
			Path:        entry.Path,
		}); err != nil {
			return fmt.Errorf("delete entry %s: %w", entry.Path, err)
		}
	}
	for _, entry := range entries {
		if err := qtx.UpsertEntry(ctx, dbgen.UpsertEntryParams{
			Fingerprint: fingerprint,
			Path:        entry.path,
			Content:     entry.content,
		}); err != nil {
			return fmt.Errorf("upsert entry %s: %w", entry.path, err)
		}
	}
	if err := qtx.UpdateGitSyncState(ctx, dbgen.UpdateGitSyncStateParams{
		LastSyncedCommit:      commit,
		LastSyncedEntriesHash: entriesHash,
		Fingerprint:           fingerprint,
	}); err != nil {
		return fmt.Errorf("update sync state: %w", err)
	}
	if err := qtx.DeleteGitSyncBase(ctx, fingerprint); err != nil {
		return fmt.Errorf("reset merge base: %w", err)
	}
	for _, entry := range entries {
		if err := qtx.UpsertGitSyncBase(ctx, dbgen.UpsertGitSyncBaseParams{
			Fingerprint: fingerprint,
			Path:        entry.path,
			ContentHash: entryContentHash(entry.content),
		}); err != nil {
			return fmt.Errorf("record merge base entry %s: %w", entry.path, err)
		}
	}
	if err := tx.Commit(); err != nil {
		return fmt.Errorf("commit merge: %w", err)
	}
	return nil
}
