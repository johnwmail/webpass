package srv

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/johnwmail/webpass/db/dbgen"
)

func TestMaxRepoBytesFromEnv(t *testing.T) {
	t.Setenv("GIT_MAX_REPO_MB", "")
	if got := maxRepoBytes(); got != 512<<20 {
		t.Fatalf("default = %d", got)
	}
	t.Setenv("GIT_MAX_REPO_MB", "64")
	if got := maxRepoBytes(); got != 64<<20 {
		t.Fatalf("custom = %d", got)
	}
	for _, bad := range []string{"0", "15", "9000", "abc", "-5"} {
		t.Setenv("GIT_MAX_REPO_MB", bad)
		if got := maxRepoBytes(); got != 512<<20 {
			t.Fatalf("%q should fall back to the default, got %d", bad, got)
		}
	}
}

// A clone that keeps writing must be cancelled once the destination passes the
// budget, whatever transport produced the data.
func TestRunWithRepoLimitCancelsOversizedClone(t *testing.T) {
	dir := t.TempDir()
	err := runWithRepoLimit(context.Background(), dir, 1<<20, func(ctx context.Context) error {
		chunk := make([]byte, 256<<10)
		for i := 0; ; i++ {
			select {
			case <-ctx.Done():
				return ctx.Err()
			default:
			}
			if err := os.WriteFile(filepath.Join(dir, fmt.Sprintf("f%d", i)), chunk, 0o600); err != nil {
				return err
			}
		}
	})
	if !errors.Is(err, errRepoTooLarge) {
		t.Fatalf("expected errRepoTooLarge, got %v", err)
	}
}

func TestRepoUsageRejectsTooManyFiles(t *testing.T) {
	old := maxRepoFiles
	maxRepoFiles = 5
	t.Cleanup(func() { maxRepoFiles = old })

	dir := t.TempDir()
	for i := 0; i < 5; i++ {
		if err := os.WriteFile(filepath.Join(dir, fmt.Sprintf("f%d", i)), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	if repoUsage(dir, 1<<20) {
		t.Fatal("5 files are within the budget")
	}
	if err := os.WriteFile(filepath.Join(dir, "f5"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if !repoUsage(dir, 1<<20) {
		t.Fatal("6 files must exceed the budget")
	}
}

func TestRunWithRepoLimitPassesThroughResult(t *testing.T) {
	dir := t.TempDir()
	want := errors.New("boom")
	if err := runWithRepoLimit(context.Background(), dir, 1<<20, func(context.Context) error { return want }); !errors.Is(err, want) {
		t.Fatalf("expected the inner error, got %v", err)
	}
	if err := runWithRepoLimit(context.Background(), dir, 1<<20, func(context.Context) error { return nil }); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
}

// Push and pull use shallow clones; the history on the remote must still grow
// (not be rewritten) and a pull must import the pushed entries.
func TestGitPushPullShallowRoundTrip(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not available")
	}
	t.Setenv("GIT_ALLOW_LOCAL_REPOS", "true")
	s := newTestServer(t)
	ctx := context.Background()
	fp := "shallow1"

	if err := s.Q.CreateUser(ctx, dbgen.CreateUserParams{Fingerprint: fp, PasswordHash: "h", PublicKey: "pk", GpgID: &fp}); err != nil {
		t.Fatal(err)
	}
	remote := t.TempDir()
	mustRunGit(t, "init", "--bare", "--initial-branch=master", remote)
	if err := s.GitService.Configure(ctx, fp, "file://"+remote, "enc", "", "https", "HEAD"); err != nil {
		t.Fatalf("configure: %v", err)
	}

	put := func(path, content string) {
		t.Helper()
		if err := s.Q.UpsertEntry(ctx, dbgen.UpsertEntryParams{Fingerprint: fp, Path: path, Content: []byte(content)}); err != nil {
			t.Fatal(err)
		}
	}
	put("a/one", "blob-1")
	if _, err := s.GitService.Push(ctx, fp, "tok", false); err != nil {
		t.Fatalf("first push: %v", err)
	}
	put("a/two", "blob-2")
	res, err := s.GitService.Push(ctx, fp, "tok", false) // on top of an existing remote tip
	if err != nil {
		t.Fatalf("second push: %v", err)
	}
	if res.EntriesChanged != 2 {
		t.Fatalf("expected 2 entries pushed, got %d", res.EntriesChanged)
	}

	out, err := exec.Command("git", "-C", remote, "rev-list", "--count", "master").CombinedOutput()
	if err != nil {
		t.Fatalf("rev-list: %v: %s", err, out)
	}
	if strings.TrimSpace(string(out)) != "2" {
		t.Fatalf("remote history should have 2 commits, got %q", strings.TrimSpace(string(out)))
	}

	// Pull replaces the local copy with the remote's.
	if err := s.Q.DeleteEntry(ctx, dbgen.DeleteEntryParams{Fingerprint: fp, Path: "a/two"}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.GitService.Pull(ctx, fp, "tok", true); err != nil {
		t.Fatalf("pull: %v", err)
	}
	entries, err := s.Q.ListEntries(ctx, fp)
	if err != nil {
		t.Fatal(err)
	}
	if len(entries) != 2 {
		t.Fatalf("expected 2 entries after pull, got %d", len(entries))
	}
}
