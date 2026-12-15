package srv

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/johnwmail/webpass/db/dbgen"
)

func mergeTestEntry(t *testing.T, s *Server, fp, path, content string) {
	t.Helper()
	putTestEntry(t, s, fp, path, content)
}

func deleteTestEntry(t *testing.T, s *Server, fp, path string) {
	t.Helper()
	if err := s.Q.DeleteEntry(context.Background(), dbgen.DeleteEntryParams{Fingerprint: fp, Path: path}); err != nil {
		t.Fatalf("delete %s: %v", path, err)
	}
}

func deleteOnRemote(t *testing.T, remote, branch, path string) {
	t.Helper()
	work := t.TempDir()
	mustRunGit(t, "clone", remote, work)
	mustRunGit(t, "-C", work, "checkout", "-B", branch)
	mustRunGit(t, "-C", work, "config", "user.name", "Other")
	mustRunGit(t, "-C", work, "config", "user.email", "other@example.com")
	mustRunGit(t, "-C", work, "rm", path)
	mustRunGit(t, "-C", work, "commit", "-m", "other delete")
	mustRunGit(t, "-C", work, "push", "origin", branch)
}

func remoteShow(t *testing.T, remote, spec string) string {
	t.Helper()
	out, err := exec.Command("git", "-C", remote, "show", spec).Output()
	if err != nil {
		t.Fatalf("git show %s: %v", spec, err)
	}
	return string(out)
}

func remoteHas(t *testing.T, remote, spec string) bool {
	t.Helper()
	return exec.Command("git", "-C", remote, "cat-file", "-e", spec).Run() == nil
}

func remoteRevCount(t *testing.T, remote, branch string) string {
	t.Helper()
	return strings.TrimSpace(mustRunGit(t, "-C", remote, "rev-list", "--count", branch))
}

func entryContents(t *testing.T, s *Server, fp string) map[string]string {
	t.Helper()
	rows, err := s.Q.ListEntriesContent(context.Background(), fp)
	if err != nil {
		t.Fatalf("list entries: %v", err)
	}
	out := make(map[string]string, len(rows))
	for _, row := range rows {
		out[row.Path] = string(row.Content)
	}
	return out
}

func TestPlanMergeCases(t *testing.T) {
	base := map[string]string{
		"unchanged":     entryContentHash([]byte("u")),
		"local-only":    entryContentHash([]byte("l-base")),
		"remote-only":   entryContentHash([]byte("r-base")),
		"both-same":     entryContentHash([]byte("s-base")),
		"both-modified": entryContentHash([]byte("m-base")),
		"local-del":     entryContentHash([]byte("ld-base")),
		"remote-del":    entryContentHash([]byte("rd-base")),
	}
	local := []syncEntry{
		{path: "unchanged", content: []byte("u")},
		{path: "local-only", content: []byte("l-new")},
		{path: "remote-only", content: []byte("r-base")},
		{path: "both-same", content: []byte("s-new")},
		{path: "both-modified", content: []byte("m-local")},
		// local-del removed
		{path: "remote-del", content: []byte("rd-local")},
		{path: "local-added", content: []byte("la")},
	}
	remote := []syncEntry{
		{path: "unchanged", content: []byte("u")},
		{path: "local-only", content: []byte("l-base")},
		{path: "remote-only", content: []byte("r-new")},
		{path: "both-same", content: []byte("s-new")},
		{path: "both-modified", content: []byte("m-remote")},
		{path: "local-del", content: []byte("ld-remote")},
		// remote-del removed
		{path: "remote-added", content: []byte("ra")},
	}

	plan := planMerge(base, local, remote)
	if len(plan.conflicts) != 3 {
		t.Fatalf("expected 3 conflicts, got %d: %+v", len(plan.conflicts), plan.conflicts)
	}
	byPath := map[string]MergeConflict{}
	for _, c := range plan.conflicts {
		byPath[c.Path] = c
	}
	if byPath["both-modified"].Reason != "both_modified" {
		t.Fatalf("both-modified reason = %q", byPath["both-modified"].Reason)
	}
	if byPath["local-del"].Reason != "local_deleted_remote_modified" || byPath["local-del"].Local != nil || byPath["local-del"].Remote == nil {
		t.Fatalf("unexpected local-del conflict: %+v", byPath["local-del"])
	}
	if byPath["remote-del"].Reason != "local_modified_remote_deleted" || byPath["remote-del"].Remote != nil || byPath["remote-del"].Local == nil {
		t.Fatalf("unexpected remote-del conflict: %+v", byPath["remote-del"])
	}

	want := map[string]string{
		"unchanged":    "u",
		"local-only":   "l-new",
		"remote-only":  "r-new",
		"both-same":    "s-new",
		"local-added":  "la",
		"remote-added": "ra",
	}
	if len(plan.merged) != len(want) {
		t.Fatalf("expected %d merged entries, got %d: %+v", len(want), len(plan.merged), plan.merged)
	}
	for path, content := range want {
		got, ok := plan.merged[path]
		if !ok || string(got.content) != content {
			t.Fatalf("merged[%s] = %q ok=%v, want %q", path, got.content, ok, content)
		}
	}
	if plan.autoMerged != 2 {
		t.Fatalf("expected 2 auto-merged remote changes, got %d", plan.autoMerged)
	}
}

func TestMergeNoBaselineBothAddedConflict(t *testing.T) {
	fp := "merge-nobase"
	s, remote := newLocalGitSync(t, fp, "HEAD")
	ctx := context.Background()

	commitOnRemote(t, remote, "master", "a/one.gpg", []byte("remote-a"))
	commitOnRemote(t, remote, "master", "b/two.gpg", []byte("remote-b"))
	mergeTestEntry(t, s, fp, "a/one", "local-a")

	_, err := s.GitService.Merge(ctx, fp, "tok", nil)
	var conflict *MergeConflictError
	if !errors.As(err, &conflict) {
		t.Fatalf("expected merge conflict, got %T: %v", err, err)
	}
	if len(conflict.Conflicts) != 1 || conflict.Conflicts[0].Path != "a/one" || conflict.Conflicts[0].Reason != "both_added" {
		t.Fatalf("unexpected conflicts: %+v", conflict.Conflicts)
	}
	if contents := entryContents(t, s, fp); len(contents) != 1 || contents["a/one"] != "local-a" {
		t.Fatalf("conflict must not change local DB: %+v", contents)
	}

	res, err := s.GitService.Merge(ctx, fp, "tok", map[string]string{"a/one": "remote"})
	if err != nil {
		t.Fatalf("resolved merge: %v", err)
	}
	if res.ConflictsResolved != 1 || res.Status != "success" {
		t.Fatalf("unexpected result: %+v", res)
	}
	got := entryContents(t, s, fp)
	if got["a/one"] != "remote-a" || got["b/two"] != "remote-b" || len(got) != 2 {
		t.Fatalf("unexpected entries after merge: %+v", got)
	}
}

func TestMergeAutoMergesOneSidedChanges(t *testing.T) {
	fp := "merge-auto"
	s, remote := newLocalGitSync(t, fp, "HEAD")
	ctx := context.Background()

	mergeTestEntry(t, s, fp, "a/one", "local-old")
	mergeTestEntry(t, s, fp, "b/two", "b-old")
	if _, err := s.GitService.Push(ctx, fp, "tok", false); err != nil {
		t.Fatalf("seed push: %v", err)
	}

	// Remote updates b and adds c while local updates a.
	commitOnRemote(t, remote, "master", "b/two.gpg", []byte("b-remote"))
	commitOnRemote(t, remote, "master", "c/three.gpg", []byte("c-remote"))
	mergeTestEntry(t, s, fp, "a/one", "local-new")

	res, err := s.GitService.Merge(ctx, fp, "tok", nil)
	if err != nil {
		t.Fatalf("merge: %v", err)
	}
	if res.AutoMerged != 2 || res.ConflictsResolved != 0 || res.EntriesChanged != 2 {
		t.Fatalf("unexpected result: %+v", res)
	}

	got := entryContents(t, s, fp)
	if got["a/one"] != "local-new" || got["b/two"] != "b-remote" || got["c/three"] != "c-remote" || len(got) != 3 {
		t.Fatalf("unexpected merged entries: %+v", got)
	}
	if out := remoteShow(t, remote, "master:a/one.gpg"); out != "local-new" {
		t.Fatalf("remote a/one = %q", out)
	}
	if out := remoteShow(t, remote, "master:b/two.gpg"); out != "b-remote" {
		t.Fatalf("remote b/two = %q", out)
	}
	if out := remoteShow(t, remote, "master:c/three.gpg"); out != "c-remote" {
		t.Fatalf("remote c/three = %q", out)
	}

	// The merge commit extends history rather than rewriting it.
	if count := remoteRevCount(t, remote, "master"); count == "2" || count == "3" {
		t.Fatalf("expected merge history to grow beyond seed commits, got %s commits", count)
	}

	// Second merge is a no-op and keeps the base.
	before := remoteRevCount(t, remote, "master")
	res, err = s.GitService.Merge(ctx, fp, "tok", nil)
	if err != nil {
		t.Fatalf("idempotent merge: %v", err)
	}
	if res.EntriesChanged != 0 || res.AutoMerged != 0 {
		t.Fatalf("expected no-op merge, got %+v", res)
	}
	if after := remoteRevCount(t, remote, "master"); after != before {
		t.Fatalf("no-op merge added commits: %s -> %s", before, after)
	}
}

func TestMergeConflictBothModifiedAndKeepRemote(t *testing.T) {
	fp := "merge-conflict"
	s, remote := newLocalGitSync(t, fp, "HEAD")
	ctx := context.Background()

	mergeTestEntry(t, s, fp, "a/one", "base")
	if _, err := s.GitService.Push(ctx, fp, "tok", false); err != nil {
		t.Fatalf("seed push: %v", err)
	}
	commitOnRemote(t, remote, "master", "a/one.gpg", []byte("remote-version"))
	mergeTestEntry(t, s, fp, "a/one", "local-version")

	_, err := s.GitService.Merge(ctx, fp, "tok", nil)
	var conflict *MergeConflictError
	if !errors.As(err, &conflict) {
		t.Fatalf("expected conflict, got %T: %v", err, err)
	}
	if len(conflict.Conflicts) != 1 {
		t.Fatalf("expected 1 conflict, got %+v", conflict.Conflicts)
	}
	c := conflict.Conflicts[0]
	if c.Path != "a/one" || c.Reason != "both_modified" || c.Local == nil || c.Remote == nil {
		t.Fatalf("unexpected conflict: %+v", c)
	}
	localBytes, err := base64.StdEncoding.DecodeString(c.Local.Content)
	if err != nil || string(localBytes) != "local-version" || c.Local.Size != len("local-version") || c.Local.UpdatedAt == "" {
		t.Fatalf("unexpected local side: %+v decoded=%q err=%v", c.Local, localBytes, err)
	}
	remoteBytes, err := base64.StdEncoding.DecodeString(c.Remote.Content)
	if err != nil || string(remoteBytes) != "remote-version" || c.Remote.Size != len("remote-version") {
		t.Fatalf("unexpected remote side: %+v decoded=%q err=%v", c.Remote, remoteBytes, err)
	}

	// Nothing was changed by the conflicting attempt.
	if got := entryContents(t, s, fp)["a/one"]; got != "local-version" {
		t.Fatalf("local changed during conflict: %q", got)
	}
	if out := remoteShow(t, remote, "master:a/one.gpg"); out != "remote-version" {
		t.Fatalf("remote changed during conflict: %q", out)
	}

	// Keep remote; merged set equals the remote already, so no new commit.
	commitsBefore := remoteRevCount(t, remote, "master")
	res, err := s.GitService.Merge(ctx, fp, "tok", map[string]string{"a/one": "remote"})
	if err != nil {
		t.Fatalf("merge resolving remote: %v", err)
	}
	if res.ConflictsResolved != 1 || res.EntriesChanged != 1 {
		t.Fatalf("unexpected result: %+v", res)
	}
	if got := entryContents(t, s, fp)["a/one"]; got != "remote-version" {
		t.Fatalf("local after keep remote = %q", got)
	}
	if out := remoteShow(t, remote, "master:a/one.gpg"); out != "remote-version" {
		t.Fatalf("remote after keep remote = %q", out)
	}
	if after := remoteRevCount(t, remote, "master"); after != commitsBefore {
		t.Fatalf("keep remote should not create an empty merge commit: %s -> %s", commitsBefore, after)
	}

	// Base was updated so a subsequent merge is clean.
	if _, err := s.GitService.Merge(ctx, fp, "tok", nil); err != nil {
		t.Fatalf("merge after resolution: %v", err)
	}
}

func TestMergeConflictKeepLocalPushes(t *testing.T) {
	fp := "merge-keep-local"
	s, remote := newLocalGitSync(t, fp, "HEAD")
	ctx := context.Background()

	mergeTestEntry(t, s, fp, "a/one", "base")
	if _, err := s.GitService.Push(ctx, fp, "tok", false); err != nil {
		t.Fatalf("seed push: %v", err)
	}
	commitOnRemote(t, remote, "master", "a/one.gpg", []byte("remote-version"))
	mergeTestEntry(t, s, fp, "a/one", "local-version")

	res, err := s.GitService.Merge(ctx, fp, "tok", map[string]string{"a/one": "local"})
	if err != nil {
		t.Fatalf("merge keeping local: %v", err)
	}
	if res.ConflictsResolved != 1 || res.EntriesChanged != 0 {
		t.Fatalf("unexpected result: %+v", res)
	}
	if got := entryContents(t, s, fp)["a/one"]; got != "local-version" {
		t.Fatalf("local = %q", got)
	}
	if out := remoteShow(t, remote, "master:a/one.gpg"); out != "local-version" {
		t.Fatalf("remote after keep local = %q", out)
	}
}

func TestMergeDeleteModifyConflicts(t *testing.T) {
	t.Run("local deleted, remote modified, keep local deletes", func(t *testing.T) {
		fp := "merge-delmod"
		s, remote := newLocalGitSync(t, fp, "HEAD")
		ctx := context.Background()
		mergeTestEntry(t, s, fp, "a/one", "base")
		if _, err := s.GitService.Push(ctx, fp, "tok", false); err != nil {
			t.Fatalf("seed push: %v", err)
		}
		commitOnRemote(t, remote, "master", "a/one.gpg", []byte("remote-mod"))
		deleteTestEntry(t, s, fp, "a/one")

		_, err := s.GitService.Merge(ctx, fp, "tok", nil)
		var conflict *MergeConflictError
		if !errors.As(err, &conflict) || len(conflict.Conflicts) != 1 {
			t.Fatalf("expected conflict, got %T: %v", err, err)
		}
		c := conflict.Conflicts[0]
		if c.Reason != "local_deleted_remote_modified" || c.Local != nil || c.Remote == nil {
			t.Fatalf("unexpected conflict: %+v", c)
		}

		res, err := s.GitService.Merge(ctx, fp, "tok", map[string]string{"a/one": "local"})
		if err != nil {
			t.Fatalf("resolve keep local: %v", err)
		}
		if res.ConflictsResolved != 1 || len(entryContents(t, s, fp)) != 0 {
			t.Fatalf("expected deletion, result=%+v entries=%+v", res, entryContents(t, s, fp))
		}
		if remoteHas(t, remote, "master:a/one.gpg") {
			t.Fatal("remote entry should be deleted")
		}
	})

	t.Run("local modified, remote deleted, keep local restores", func(t *testing.T) {
		fp := "merge-moddel"
		s, remote := newLocalGitSync(t, fp, "HEAD")
		ctx := context.Background()
		mergeTestEntry(t, s, fp, "a/one", "base")
		if _, err := s.GitService.Push(ctx, fp, "tok", false); err != nil {
			t.Fatalf("seed push: %v", err)
		}
		deleteOnRemote(t, remote, "master", "a/one.gpg")
		mergeTestEntry(t, s, fp, "a/one", "local-mod")

		_, err := s.GitService.Merge(ctx, fp, "tok", nil)
		var conflict *MergeConflictError
		if !errors.As(err, &conflict) || len(conflict.Conflicts) != 1 {
			t.Fatalf("expected conflict, got %T: %v", err, err)
		}
		c := conflict.Conflicts[0]
		if c.Reason != "local_modified_remote_deleted" || c.Remote != nil || c.Local == nil {
			t.Fatalf("unexpected conflict: %+v", c)
		}

		if _, err := s.GitService.Merge(ctx, fp, "tok", map[string]string{"a/one": "local"}); err != nil {
			t.Fatalf("resolve keep local: %v", err)
		}
		if got := entryContents(t, s, fp)["a/one"]; got != "local-mod" {
			t.Fatalf("local after merge = %q", got)
		}
		if out := remoteShow(t, remote, "master:a/one.gpg"); out != "local-mod" {
			t.Fatalf("remote after restore = %q", out)
		}
	})
}

func TestMergeReplansWhenRemoteMoves(t *testing.T) {
	fp := "merge-replan"
	s, remote := newLocalGitSync(t, fp, "HEAD")
	ctx := context.Background()

	mergeTestEntry(t, s, fp, "a/one", "a-base")
	mergeTestEntry(t, s, fp, "c/three", "c-base")
	if _, err := s.GitService.Push(ctx, fp, "tok", false); err != nil {
		t.Fatalf("seed push: %v", err)
	}
	commitOnRemote(t, remote, "master", "a/one.gpg", []byte("a-remote"))
	mergeTestEntry(t, s, fp, "a/one", "a-local")
	mergeTestEntry(t, s, fp, "c/three", "c-local")

	_, err := s.GitService.Merge(ctx, fp, "tok", nil)
	var conflict *MergeConflictError
	if !errors.As(err, &conflict) || len(conflict.Conflicts) != 1 || conflict.Conflicts[0].Path != "a/one" {
		t.Fatalf("expected only a/one conflict first, got %T: %v", err, err)
	}

	// Remote moves again and now also conflicts on c/three.
	commitOnRemote(t, remote, "master", "c/three.gpg", []byte("c-remote"))

	_, err = s.GitService.Merge(ctx, fp, "tok", map[string]string{"a/one": "remote"})
	if !errors.As(err, &conflict) || len(conflict.Conflicts) != 2 {
		t.Fatalf("expected both conflicts, got %T: %v", err, err)
	}
	if got := entryContents(t, s, fp); got["a/one"] != "a-local" || got["c/three"] != "c-local" {
		t.Fatalf("replan must not apply partial changes: %+v", got)
	}

	res, err := s.GitService.Merge(ctx, fp, "tok", map[string]string{"a/one": "remote", "c/three": "local"})
	if err != nil {
		t.Fatalf("resolve both: %v", err)
	}
	if res.ConflictsResolved != 2 {
		t.Fatalf("unexpected result: %+v", res)
	}
	got := entryContents(t, s, fp)
	if got["a/one"] != "a-remote" || got["c/three"] != "c-local" {
		t.Fatalf("unexpected final entries: %+v", got)
	}
	if out := remoteShow(t, remote, "master:c/three.gpg"); out != "c-local" {
		t.Fatalf("remote c/three = %q", out)
	}
}

func TestMergeFailureIsLogged(t *testing.T) {
	t.Setenv("GIT_ALLOW_LOCAL_REPOS", "true")
	s := newTestServer(t)
	ctx := context.Background()
	fp := "merge-fail-log"
	mustCreateUser(t, s, fp)
	missing := filepath.Join(t.TempDir(), "missing.git")
	if err := s.GitService.Configure(ctx, fp, "file://"+missing, "enc", "", "https", "HEAD"); err != nil {
		t.Fatalf("configure: %v", err)
	}

	if _, err := s.GitService.Merge(ctx, fp, "super-secret-token", nil); err == nil {
		t.Fatal("expected merge to fail")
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
	if len(logs) == 0 || logs[0].Operation != "merge" || logs[0].Status != "failed" {
		t.Fatalf("expected failed merge log, got %+v", logs)
	}
	if logs[0].Message == nil || strings.Contains(*logs[0].Message, "super-secret-token") {
		t.Fatalf("failure log leaked token: %v", logs[0].Message)
	}
}

func TestGitMergeHTTPConflictAndResolution(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary not available")
	}
	t.Setenv("GIT_ALLOW_LOCAL_REPOS", "true")
	t.Setenv("RATE_LIMIT_ATTEMPTS", "100")
	s := newTestServer(t)
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(ts.Close)
	ctx := context.Background()

	fp := "mergehttp1"
	csrf := getCSRFToken(t, ts)
	resp := doReq(t, ts, "POST", "/api", fmt.Sprintf(`{"password":"password1234","public_key":"pk","fingerprint":%q}`, fp), "")
	expectStatus(t, resp, http.StatusCreated)
	_ = resp.Body.Close()
	token := loginToken(t, ts, fp, "password1234")

	remote := t.TempDir()
	mustRunGit(t, "init", "--bare", "--initial-branch=master", remote)
	if err := s.GitService.Configure(ctx, fp, "file://"+remote, "enc", "", "https", "HEAD"); err != nil {
		t.Fatalf("configure: %v", err)
	}
	mergeTestEntry(t, s, fp, "a/one", "base")
	if _, err := s.GitService.Push(ctx, fp, "tok", false); err != nil {
		t.Fatalf("seed push: %v", err)
	}
	commitOnRemote(t, remote, "master", "a/one.gpg", []byte("remote-version"))
	mergeTestEntry(t, s, fp, "a/one", "local-version")

	resp = doReqWithCSRF(t, ts, "POST", "/api/"+fp+"/git/merge", `{"token":"tok"}`, token, csrf)
	expectStatus(t, resp, http.StatusConflict)
	var conflictBody struct {
		Status       string          `json:"status"`
		Code         string          `json:"code"`
		Error        string          `json:"error"`
		AutoMerged   int             `json:"auto_merged"`
		RemoteCommit string          `json:"remote_commit"`
		Conflicts    []MergeConflict `json:"conflicts"`
	}
	decodeJSON(t, resp, &conflictBody)
	if conflictBody.Status != "conflicts" || conflictBody.Code != "merge_conflict" || len(conflictBody.Conflicts) != 1 || conflictBody.RemoteCommit == "" {
		t.Fatalf("unexpected conflict response: %+v", conflictBody)
	}

	// Invalid resolution value is rejected.
	resp = doReqWithCSRF(t, ts, "POST", "/api/"+fp+"/git/merge", `{"token":"tok","resolutions":{"a/one":"both"}}`, token, csrf)
	expectStatus(t, resp, http.StatusBadRequest)
	_ = resp.Body.Close()

	body, _ := json.Marshal(map[string]interface{}{
		"token":       "tok",
		"resolutions": map[string]string{"a/one": "local"},
	})
	resp = doReqWithCSRF(t, ts, "POST", "/api/"+fp+"/git/merge", string(body), token, csrf)
	expectStatus(t, resp, http.StatusOK)
	var mergeResp MergeResult
	decodeJSON(t, resp, &mergeResp)
	if mergeResp.Status != "success" || mergeResp.Operation != "merge" || mergeResp.ConflictsResolved != 1 {
		t.Fatalf("unexpected merge response: %+v", mergeResp)
	}
	if out := remoteShow(t, remote, "master:a/one.gpg"); out != "local-version" {
		t.Fatalf("remote after merge = %q", out)
	}
}

// Ensure the merge base table is populated by plain push/pull too.
func TestMergeIntoEmptyRemote(t *testing.T) {
	fp := "merge-empty-remote"
	s, remote := newLocalGitSync(t, fp, "HEAD")
	ctx := context.Background()
	mergeTestEntry(t, s, fp, "a/one", "first")

	res, err := s.GitService.Merge(ctx, fp, "tok", nil)
	if err != nil {
		t.Fatalf("merge into empty remote: %v", err)
	}
	if res.Status != "success" {
		t.Fatalf("unexpected result: %+v", res)
	}
	if out := remoteShow(t, remote, "master:a/one.gpg"); out != "first" {
		t.Fatalf("remote entry = %q", out)
	}
	if got := entryContents(t, s, fp)["a/one"]; got != "first" {
		t.Fatalf("local entry = %q", got)
	}
}

func TestSyncUpdatesMergeBaseSnapshot(t *testing.T) {
	fp := "merge-base-update"
	s, remote := newLocalGitSync(t, fp, "HEAD")
	ctx := context.Background()
	mergeTestEntry(t, s, fp, "a/one", "one")
	if _, err := s.GitService.Push(ctx, fp, "tok", false); err != nil {
		t.Fatalf("push: %v", err)
	}
	base, err := s.Q.ListGitSyncBase(ctx, fp)
	if err != nil || len(base) != 1 || base[0].Path != "a/one" || base[0].ContentHash != entryContentHash([]byte("one")) {
		t.Fatalf("unexpected base after push: %+v err=%v", base, err)
	}

	// Deleting locally resolves cleanly against an unchanged remote.
	deleteTestEntry(t, s, fp, "a/one")
	if _, err := s.GitService.Merge(ctx, fp, "tok", nil); err != nil {
		t.Fatalf("merge local delete: %v", err)
	}
	if remoteHas(t, remote, "master:a/one.gpg") {
		t.Fatal("remote entry should be removed by merge")
	}
	base, err = s.Q.ListGitSyncBase(ctx, fp)
	if err != nil || len(base) != 0 {
		t.Fatalf("expected empty base after deletion merge, got %+v err=%v", base, err)
	}
}
