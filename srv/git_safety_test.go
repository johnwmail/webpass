package srv

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/johnwmail/webpass/db/dbgen"
)

func newLocalGitSync(t *testing.T, fp, branch string) (*Server, string) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not available")
	}
	t.Setenv("GIT_ALLOW_LOCAL_REPOS", "true")
	s := newTestServer(t)
	mustCreateUser(t, s, fp)
	remote := t.TempDir()
	mustRunGit(t, "init", "--bare", "--initial-branch=master", remote)
	if err := s.GitService.Configure(context.Background(), fp, "file://"+remote, "enc", "", "https", branch); err != nil {
		t.Fatalf("configure: %v", err)
	}
	return s, remote
}

func putTestEntry(t *testing.T, s *Server, fp, path, content string) {
	t.Helper()
	if err := s.Q.UpsertEntry(context.Background(), dbgen.UpsertEntryParams{
		Fingerprint: fp,
		Path:        path,
		Content:     []byte(content),
	}); err != nil {
		t.Fatalf("upsert %s: %v", path, err)
	}
}

// commitOnRemote simulates another writer (for example `pass git push`)
// advancing the remote branch.
func commitOnRemote(t *testing.T, remote, branch, path string, content []byte) {
	t.Helper()
	work := t.TempDir()
	mustRunGit(t, "clone", remote, work)
	mustRunGit(t, "-C", work, "checkout", "-B", branch)
	mustRunGit(t, "-C", work, "config", "user.name", "Other")
	mustRunGit(t, "-C", work, "config", "user.email", "other@example.com")
	target := filepath.Join(work, path)
	if err := os.MkdirAll(filepath.Dir(target), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, content, 0600); err != nil {
		t.Fatal(err)
	}
	mustRunGit(t, "-C", work, "add", path)
	mustRunGit(t, "-C", work, "commit", "-m", "other writer")
	mustRunGit(t, "-C", work, "push", "origin", branch)
}

func TestGitPushNoChangesIsNoOp(t *testing.T) {
	s, remote := newLocalGitSync(t, "safety-noop", "HEAD")
	ctx := context.Background()
	putTestEntry(t, s, "safety-noop", "a/one", "blob-1")

	if _, err := s.GitService.Push(ctx, "safety-noop", "tok", false); err != nil {
		t.Fatalf("first push: %v", err)
	}
	res, err := s.GitService.Push(ctx, "safety-noop", "tok", false)
	if err != nil {
		t.Fatalf("second push with no changes should be a no-op: %v", err)
	}
	if res.Status != "success" || res.EntriesChanged != 0 {
		t.Fatalf("unexpected no-op result: %+v", res)
	}

	out := strings.TrimSpace(mustRunGit(t, "-C", remote, "rev-list", "--count", "master"))
	if out != "1" {
		t.Fatalf("no-op push should not add a commit, got %s commits", out)
	}
}

func TestGitPushRejectsDivergedRemoteUnlessForced(t *testing.T) {
	s, remote := newLocalGitSync(t, "safety-diverge", "HEAD")
	ctx := context.Background()
	fp := "safety-diverge"
	putTestEntry(t, s, fp, "a/one", "blob-1")
	if _, err := s.GitService.Push(ctx, fp, "tok", false); err != nil {
		t.Fatalf("initial push: %v", err)
	}

	// Another client pushes a new entry to the remote.
	commitOnRemote(t, remote, "master", "other/two.gpg", []byte("other-blob"))
	// Local also changes.
	putTestEntry(t, s, fp, "a/three", "blob-3")

	_, err := s.GitService.Push(ctx, fp, "tok", false)
	var conflict *SyncConflictError
	if !errors.As(err, &conflict) || conflict.Reason != "diverged" {
		t.Fatalf("expected diverged conflict, got %T: %v", err, err)
	}

	// Plain pull is allowed only if local has no unsynced changes; here it has.
	if _, err := s.GitService.Pull(ctx, fp, "tok", false); err == nil {
		t.Fatal("pull should conflict while local entries changed")
	}

	if _, err := s.GitService.Push(ctx, fp, "tok", true); err != nil {
		t.Fatalf("forced push: %v", err)
	}
	if out := strings.TrimSpace(mustRunGit(t, "-C", remote, "show", "master:a/three.gpg")); out != "blob-3" {
		t.Fatalf("forced push did not upload local entry: %q", out)
	}
	if err := exec.Command("git", "-C", remote, "cat-file", "-e", "master:other/two.gpg").Run(); err == nil {
		t.Fatal("forced push should replace the remote entry set")
	}
}

func TestGitPushRemoteChangedButLocalUnchanged(t *testing.T) {
	s, remote := newLocalGitSync(t, "safety-remote", "HEAD")
	ctx := context.Background()
	fp := "safety-remote"
	putTestEntry(t, s, fp, "a/one", "blob-1")
	if _, err := s.GitService.Push(ctx, fp, "tok", false); err != nil {
		t.Fatalf("initial push: %v", err)
	}
	commitOnRemote(t, remote, "master", "a/two.gpg", []byte("blob-2"))

	_, err := s.GitService.Push(ctx, fp, "tok", false)
	var conflict *SyncConflictError
	if !errors.As(err, &conflict) || conflict.Reason != "remote_changed" {
		t.Fatalf("expected remote_changed conflict, got %T: %v", err, err)
	}
}

func TestGitPullRejectsUnsyncedLocalChangesUnlessForced(t *testing.T) {
	s, _ := newLocalGitSync(t, "safety-pull", "HEAD")
	ctx := context.Background()
	fp := "safety-pull"
	putTestEntry(t, s, fp, "a/one", "blob-1")
	putTestEntry(t, s, fp, "a/two", "blob-2")
	if _, err := s.GitService.Push(ctx, fp, "tok", false); err != nil {
		t.Fatalf("push: %v", err)
	}

	if err := s.Q.DeleteEntry(ctx, dbgen.DeleteEntryParams{Fingerprint: fp, Path: "a/two"}); err != nil {
		t.Fatal(err)
	}

	_, err := s.GitService.Pull(ctx, fp, "tok", false)
	var conflict *SyncConflictError
	if !errors.As(err, &conflict) || conflict.Reason != "local_changed" {
		t.Fatalf("expected local_changed conflict, got %T: %v", err, err)
	}

	if _, err := s.GitService.Pull(ctx, fp, "tok", true); err != nil {
		t.Fatalf("forced pull: %v", err)
	}
	entries, err := s.Q.ListEntries(ctx, fp)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 {
		t.Fatalf("expected 2 entries after forced pull, got %d", len(entries))
	}
}

func TestGitFirstPullWithDifferentLocalEntriesNeedsForce(t *testing.T) {
	s, remote := newLocalGitSync(t, "safety-first", "HEAD")
	ctx := context.Background()
	fp := "safety-first"
	commitOnRemote(t, remote, "master", "remote/entry.gpg", []byte("remote-blob"))
	putTestEntry(t, s, fp, "local/entry", "local-blob")

	_, err := s.GitService.Pull(ctx, fp, "tok", false)
	var conflict *SyncConflictError
	if !errors.As(err, &conflict) || conflict.Reason != "local_changed" {
		t.Fatalf("expected local_changed conflict on first pull, got %T: %v", err, err)
	}

	if _, err := s.GitService.Pull(ctx, fp, "tok", true); err != nil {
		t.Fatalf("forced first pull: %v", err)
	}
	entries, err := s.Q.ListEntries(ctx, fp)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 1 || entries[0].Path != "remote/entry" {
		t.Fatalf("expected remote entry after pull, got %+v", entries)
	}
}

func TestGitPushUsesConfiguredBranch(t *testing.T) {
	s, remote := newLocalGitSync(t, "safety-branch", "main")
	ctx := context.Background()
	fp := "safety-branch"

	// Seed master so main is a non-default branch on a populated remote.
	work := t.TempDir()
	mustRunGit(t, "clone", remote, work)
	mustRunGit(t, "-C", work, "config", "user.name", "Seed")
	mustRunGit(t, "-C", work, "config", "user.email", "seed@example.com")
	if err := os.WriteFile(filepath.Join(work, "master-only.gpg"), []byte("master"), 0600); err != nil {
		t.Fatal(err)
	}
	mustRunGit(t, "-C", work, "add", "master-only.gpg")
	mustRunGit(t, "-C", work, "commit", "-m", "master seed")
	mustRunGit(t, "-C", work, "push", "origin", "master")
	mustRunGit(t, "-C", work, "checkout", "--orphan", "main")
	mustRunGit(t, "-C", work, "rm", "-rf", ".")
	// Keep the main branch free of .gpg entries so the first push is not a
	// conflict; this test only verifies branch selection.
	if err := os.WriteFile(filepath.Join(work, "README.md"), []byte("main"), 0600); err != nil {
		t.Fatal(err)
	}
	mustRunGit(t, "-C", work, "add", "README.md")
	mustRunGit(t, "-C", work, "commit", "-m", "main seed")
	mustRunGit(t, "-C", work, "push", "origin", "main")

	putTestEntry(t, s, fp, "a/one", "blob-main")
	if _, err := s.GitService.Push(ctx, fp, "tok", false); err != nil {
		t.Fatalf("push to configured branch: %v", err)
	}

	if out := strings.TrimSpace(mustRunGit(t, "-C", remote, "show", "main:a/one.gpg")); out != "blob-main" {
		t.Fatalf("main branch missing pushed entry: %q", out)
	}
	if err := exec.Command("git", "-C", remote, "cat-file", "-e", "master:a/one.gpg").Run(); err == nil {
		t.Fatal("push must not touch the non-configured master branch")
	}

	// Pull must also read the configured branch and restore its entries.
	if err := s.Q.DeleteEntry(ctx, dbgen.DeleteEntryParams{Fingerprint: fp, Path: "a/one"}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.GitService.Pull(ctx, fp, "tok", true); err != nil {
		t.Fatalf("pull from configured branch: %v", err)
	}
	entries, err := s.Q.ListEntries(ctx, fp)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, e := range entries {
		if e.Path == "a/one" {
			found = true
		}
		if e.Path == "master-only" {
			t.Fatalf("pull should not read master, got entry %s", e.Path)
		}
	}
	if !found {
		t.Fatalf("expected a/one after pull, got %+v", entries)
	}
}

func TestGitFailedSyncIsLogged(t *testing.T) {
	t.Setenv("GIT_ALLOW_LOCAL_REPOS", "true")
	s := newTestServer(t)
	ctx := context.Background()
	fp := "safety-log"
	mustCreateUser(t, s, fp)

	missing := filepath.Join(t.TempDir(), "does-not-exist.git")
	if err := s.GitService.Configure(ctx, fp, "file://"+missing, "enc", "", "https", "HEAD"); err != nil {
		t.Fatalf("configure: %v", err)
	}
	putTestEntry(t, s, fp, "a/one", "blob")

	if _, err := s.GitService.Push(ctx, fp, "super-secret-token", false); err == nil {
		t.Fatal("expected push to a missing repository to fail")
	}

	status, err := s.GitService.GetStatus(ctx, fp)
	if err != nil {
		t.Fatal(err)
	}
	if status.FailedCount != 1 {
		t.Fatalf("expected failed_count 1, got %d", status.FailedCount)
	}
	logs, err := s.Q.ListGitSyncLog(ctx, fp)
	if err != nil {
		t.Fatal(err)
	}
	if len(logs) == 0 || logs[0].Status != "failed" || logs[0].Operation != "push" {
		t.Fatalf("expected a failed push log entry, got %+v", logs)
	}
	if logs[0].Message == nil || strings.Contains(*logs[0].Message, "super-secret-token") {
		t.Fatalf("failure log must not contain the token: %v", logs[0].Message)
	}
}

func TestGitPushConflictHTTP409AndForce(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not available")
	}
	t.Setenv("GIT_ALLOW_LOCAL_REPOS", "true")
	t.Setenv("RATE_LIMIT_ATTEMPTS", "100")
	s := newTestServer(t)
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(ts.Close)
	ctx := context.Background()

	fp := "safetyhttp1"
	csrf := getCSRFToken(t, ts)
	resp := doReq(t, ts, "POST", "/api", fmt.Sprintf(`{"password":"password1234","public_key":"pk","fingerprint":%q}`, fp), "")
	expectStatus(t, resp, http.StatusCreated)
	_ = resp.Body.Close()
	token := loginToken(t, ts, fp, "password1234")

	remote := t.TempDir()
	mustRunGit(t, "init", "--bare", "--initial-branch=master", remote)
	putTestEntry(t, s, fp, "a/one", "blob-1")
	if err := s.GitService.Configure(ctx, fp, "file://"+remote, "enc", "", "https", "HEAD"); err != nil {
		t.Fatalf("configure: %v", err)
	}
	if _, err := s.GitService.Push(ctx, fp, "tok", false); err != nil {
		t.Fatalf("seed push: %v", err)
	}
	commitOnRemote(t, remote, "master", "b/two.gpg", []byte("blob-2"))

	body := `{"token":"tok"}`
	resp = doReqWithCSRF(t, ts, "POST", "/api/"+fp+"/git/push", body, token, csrf)
	expectStatus(t, resp, http.StatusConflict)
	var conflict struct {
		Error  string `json:"error"`
		Code   string `json:"code"`
		Reason string `json:"reason"`
	}
	decodeJSON(t, resp, &conflict)
	if conflict.Code != "sync_conflict" || conflict.Reason != "remote_changed" || conflict.Error == "" {
		t.Fatalf("unexpected conflict body: %+v", conflict)
	}

	resp = doReqWithCSRF(t, ts, "POST", "/api/"+fp+"/git/push", `{"token":"tok","force":true}`, token, csrf)
	expectStatus(t, resp, http.StatusOK)
	_ = resp.Body.Close()
}
