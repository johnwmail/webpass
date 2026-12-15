package srv

import (
	"bytes"
	"context"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/johnwmail/webpass/db/dbgen"
)

func TestGitServiceNew(t *testing.T) {
	tmpDir := t.TempDir()
	dbPath := filepath.Join(tmpDir, "test.sqlite3")
	repoRoot := filepath.Join(tmpDir, "git-repos")

	srv := newTestServer(t)
	gs := NewGitService(dbPath, srv.DB, srv.Q, repoRoot)

	if gs.repoRoot != repoRoot {
		t.Errorf("expected repoRoot %s, got %s", repoRoot, gs.repoRoot)
	}
}

func TestGitServiceConfigure(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()

	fingerprint := "test-fp-1"
	repoURL := "https://github.com/user/repo.git"
	encryptedPAT := "encrypted-pat-data"

	// Create user first (required for FK constraint)
	if err := s.Q.CreateUser(ctx, dbgen.CreateUserParams{
		Fingerprint:  fingerprint,
		PasswordHash: "hash",
		PublicKey:    "pk",
		GpgID:        &fingerprint,
	}); err != nil {
		t.Fatalf("failed to create user: %v", err)
	}

	// Configure git sync
	err := s.GitService.Configure(ctx, fingerprint, repoURL, encryptedPAT, "", "https", "HEAD")
	if err != nil {
		t.Fatalf("failed to configure git: %v", err)
	}

	// Verify configuration was saved
	config, err := s.Q.GetGitConfig(ctx, fingerprint)
	if err != nil {
		t.Fatalf("failed to get git config: %v", err)
	}
	if config.RepoUrl != repoURL {
		t.Errorf("expected repo URL %s, got %s", repoURL, config.RepoUrl)
	}
	if config.EncryptedPat != encryptedPAT {
		t.Errorf("expected encrypted PAT %s, got %s", encryptedPAT, config.EncryptedPat)
	}
}

func TestGitServiceConfigureUpdate(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()

	fingerprint := "test-fp-2"
	repoURL1 := "https://github.com/user/repo1.git"
	repoURL2 := "https://github.com/user/repo2.git"
	encryptedPAT := "encrypted-pat"

	// Create user first
	if err := s.Q.CreateUser(ctx, dbgen.CreateUserParams{
		Fingerprint:  fingerprint,
		PasswordHash: "hash",
		PublicKey:    "pk",
		GpgID:        &fingerprint,
	}); err != nil {
		t.Fatalf("failed to create user: %v", err)
	}

	// Initial config
	if err := s.GitService.Configure(ctx, fingerprint, repoURL1, encryptedPAT, "", "https", "HEAD"); err != nil {
		t.Fatalf("failed to configure git: %v", err)
	}

	// Update config
	if err := s.GitService.Configure(ctx, fingerprint, repoURL2, encryptedPAT, "", "https", "HEAD"); err != nil {
		t.Fatalf("failed to update git config: %v", err)
	}

	// Verify update
	config, err := s.Q.GetGitConfig(ctx, fingerprint)
	if err != nil {
		t.Fatalf("failed to get git config: %v", err)
	}
	if config.RepoUrl != repoURL2 {
		t.Errorf("expected repo URL %s, got %s", repoURL2, config.RepoUrl)
	}
}

func TestGitServiceGetStatus(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()

	fingerprint := "test-fp-5"
	repoURL := "https://github.com/user/repo.git"
	encryptedPAT := "encrypted-pat"

	// Create user first
	if err := s.Q.CreateUser(ctx, dbgen.CreateUserParams{
		Fingerprint:  fingerprint,
		PasswordHash: "hash",
		PublicKey:    "pk",
		GpgID:        &fingerprint,
	}); err != nil {
		t.Fatalf("failed to create user: %v", err)
	}

	// Before configuration
	status, err := s.GitService.GetStatus(ctx, fingerprint)
	if err != nil {
		t.Fatalf("failed to get status: %v", err)
	}
	if status.Configured {
		t.Error("expected not configured before setup")
	}

	// Configure
	if err := s.GitService.Configure(ctx, fingerprint, repoURL, encryptedPAT, "", "https", "HEAD"); err != nil {
		t.Fatalf("failed to configure git: %v", err)
	}

	// After configuration
	status, err = s.GitService.GetStatus(ctx, fingerprint)
	if err != nil {
		t.Fatalf("failed to get status: %v", err)
	}
	if !status.Configured {
		t.Error("expected configured after setup")
	}
	if status.RepoURL != repoURL {
		t.Errorf("expected repo URL %s, got %s", repoURL, status.RepoURL)
	}
	if !status.HasEncryptedPat {
		t.Error("expected encrypted PAT to be present")
	}
}

func TestGitServiceRepoDir(t *testing.T) {
	s := newTestServer(t)

	fingerprint := "test-fp-6"
	expected := filepath.Join(s.GitService.repoRoot, fingerprint)

	got, err := s.GitService.repoDir(fingerprint)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got != expected {
		t.Errorf("expected repo dir %s, got %s", expected, got)
	}
}

func TestGitServiceRepoDirRejectsTraversal(t *testing.T) {
	s := newTestServer(t)

	for _, fp := range []string{
		"",
		".",
		"..",
		"../escape",
		"..%2fescape",
		"a/b",
		`a\b`,
		"a/../b",
		"../../data/db",
	} {
		t.Run(fp, func(t *testing.T) {
			if _, err := s.GitService.repoDir(fp); err == nil {
				t.Fatalf("expected repoDir(%q) to fail", fp)
			}
		})
	}
}

func TestGitServiceGetStatusNoConfig(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()

	// Non-existent fingerprint
	status, err := s.GitService.GetStatus(ctx, "non-existent-fp")
	if err != nil {
		t.Fatalf("failed to get status: %v", err)
	}
	if status.Configured {
		t.Error("expected not configured for non-existent fingerprint")
	}
	if status.RepoURL != "" {
		t.Errorf("expected empty repo URL, got %s", status.RepoURL)
	}
}

func TestGitServiceLogGitSync(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()

	fingerprint := "test-fp-7"

	// Create user first
	if err := s.Q.CreateUser(ctx, dbgen.CreateUserParams{
		Fingerprint:  fingerprint,
		PasswordHash: "hash",
		PublicKey:    "pk",
		GpgID:        &fingerprint,
	}); err != nil {
		t.Fatalf("failed to create user: %v", err)
	}

	// Log a sync operation
	msg := "test message"
	var entriesChanged int64 = 5
	err := s.Q.LogGitSync(ctx, dbgen.LogGitSyncParams{
		Fingerprint:    fingerprint,
		Operation:      "push",
		Status:         "success",
		Message:        &msg,
		EntriesChanged: &entriesChanged,
	})
	if err != nil {
		t.Fatalf("failed to log git sync: %v", err)
	}

	// Verify log entry
	logs, err := s.Q.ListGitSyncLog(ctx, fingerprint)
	if err != nil {
		t.Fatalf("failed to list git sync log: %v", err)
	}
	if len(logs) != 1 {
		t.Fatalf("expected 1 log entry, got %d", len(logs))
	}
	if logs[0].Operation != "push" {
		t.Errorf("expected operation 'push', got %s", logs[0].Operation)
	}
	if logs[0].Status != "success" {
		t.Errorf("expected status 'success', got %s", logs[0].Status)
	}
	if logs[0].EntriesChanged == nil || *logs[0].EntriesChanged != 5 {
		t.Errorf("expected 5 entries changed, got %v", logs[0].EntriesChanged)
	}
}

func TestGitServiceUpdateUserGpgID(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()

	fingerprint := "test-fp-8"
	gpgID := "0xDEADBEEF"

	// Create user first (gpg_id defaults to fingerprint via CreateUserParams)
	if err := s.Q.CreateUser(ctx, dbgen.CreateUserParams{
		Fingerprint:  fingerprint,
		PasswordHash: "hash",
		PublicKey:    "pk",
		GpgID:        &fingerprint,
	}); err != nil {
		t.Fatalf("failed to create user: %v", err)
	}

	// Verify initial gpg_id is the fingerprint
	user, err := s.Q.GetUser(ctx, fingerprint)
	if err != nil {
		t.Fatalf("failed to get user: %v", err)
	}
	if user.GpgID == nil || *user.GpgID != fingerprint {
		t.Errorf("expected initial gpg_id %s, got %v", fingerprint, user.GpgID)
	}

	// Update gpg_id via UpdateUserGpgID
	if err := s.Q.UpdateUserGpgID(ctx, dbgen.UpdateUserGpgIDParams{
		GpgID:       &gpgID,
		Fingerprint: fingerprint,
	}); err != nil {
		t.Fatalf("failed to update gpg_id: %v", err)
	}

	// Verify gpg_id was updated in users table
	user, err = s.Q.GetUser(ctx, fingerprint)
	if err != nil {
		t.Fatalf("failed to get user: %v", err)
	}
	if user.GpgID == nil || *user.GpgID != gpgID {
		t.Errorf("expected gpg_id %s, got %v", gpgID, user.GpgID)
	}
}

// ---------------------------------------------------------------------------
// SSH Known Hosts Tests
// ---------------------------------------------------------------------------

func TestGitServiceTrustHostKey(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()

	fingerprint := "test-fp-kh-1"
	if err := s.Q.CreateUser(ctx, dbgen.CreateUserParams{
		Fingerprint:  fingerprint,
		PasswordHash: "hash",
		PublicKey:    "pk",
		GpgID:        &fingerprint,
	}); err != nil {
		t.Fatalf("failed to create user: %v", err)
	}

	// Trust a host key
	err := s.GitService.TrustHostKey(ctx, fingerprint, "github.com", "SHA256:nThbg6kXUpJWGl7E1IGOCspRomTxdCARLviKw6E5SY8")
	if err != nil {
		t.Fatalf("failed to trust host key: %v", err)
	}

	// List trusted hosts
	hosts, err := s.GitService.GetTrustedHosts(ctx, fingerprint)
	if err != nil {
		t.Fatalf("failed to list trusted hosts: %v", err)
	}
	if len(hosts) != 1 {
		t.Fatalf("expected 1 trusted host, got %d", len(hosts))
	}
	if hosts[0].Hostname != "github.com" {
		t.Errorf("expected hostname github.com, got %s", hosts[0].Hostname)
	}
	if hosts[0].HostKeyFingerprint != "SHA256:nThbg6kXUpJWGl7E1IGOCspRomTxdCARLviKw6E5SY8" {
		t.Errorf("unexpected fingerprint: %s", hosts[0].HostKeyFingerprint)
	}
}

func TestGitServiceTrustHostKeyWithPort(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()

	fingerprint := "test-fp-kh-2"
	if err := s.Q.CreateUser(ctx, dbgen.CreateUserParams{
		Fingerprint:  fingerprint,
		PasswordHash: "hash",
		PublicKey:    "pk",
		GpgID:        &fingerprint,
	}); err != nil {
		t.Fatalf("failed to create user: %v", err)
	}

	// Trust with host:port — should strip port
	err := s.GitService.TrustHostKey(ctx, fingerprint, "github.com:22", testHostKeyFP("test"))
	if err != nil {
		t.Fatalf("failed to trust host key: %v", err)
	}

	hosts, err := s.GitService.GetTrustedHosts(ctx, fingerprint)
	if err != nil {
		t.Fatalf("failed to list trusted hosts: %v", err)
	}
	if len(hosts) != 1 {
		t.Fatalf("expected 1 trusted host, got %d", len(hosts))
	}
	// Port should be stripped, stored as just "github.com"
	if hosts[0].Hostname != "github.com" {
		t.Errorf("expected hostname github.com, got %s", hosts[0].Hostname)
	}
}

func TestGitServiceDeleteTrustedHost(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()

	fingerprint := "test-fp-kh-3"
	if err := s.Q.CreateUser(ctx, dbgen.CreateUserParams{
		Fingerprint:  fingerprint,
		PasswordHash: "hash",
		PublicKey:    "pk",
		GpgID:        &fingerprint,
	}); err != nil {
		t.Fatalf("failed to create user: %v", err)
	}

	// Trust a host
	if err := s.GitService.TrustHostKey(ctx, fingerprint, "github.com", testHostKeyFP("fp1")); err != nil {
		t.Fatalf("failed to trust host key: %v", err)
	}
	if err := s.GitService.TrustHostKey(ctx, fingerprint, "gitlab.com", testHostKeyFP("fp2")); err != nil {
		t.Fatalf("failed to trust host key: %v", err)
	}

	// Delete one
	if err := s.GitService.DeleteTrustedHost(ctx, fingerprint, "github.com"); err != nil {
		t.Fatalf("failed to delete trusted host: %v", err)
	}

	hosts, err := s.GitService.GetTrustedHosts(ctx, fingerprint)
	if err != nil {
		t.Fatalf("failed to list trusted hosts: %v", err)
	}
	if len(hosts) != 1 {
		t.Fatalf("expected 1 trusted host after delete, got %d", len(hosts))
	}
	if hosts[0].Hostname != "gitlab.com" {
		t.Errorf("expected gitlab.com, got %s", hosts[0].Hostname)
	}
}

func TestGitServiceUpdateTrustedHostKey(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()

	fingerprint := "test-fp-kh-4"
	if err := s.Q.CreateUser(ctx, dbgen.CreateUserParams{
		Fingerprint:  fingerprint,
		PasswordHash: "hash",
		PublicKey:    "pk",
		GpgID:        &fingerprint,
	}); err != nil {
		t.Fatalf("failed to create user: %v", err)
	}

	// Trust with initial key
	if err := s.GitService.TrustHostKey(ctx, fingerprint, "github.com", testHostKeyFP("oldfp")); err != nil {
		t.Fatalf("failed to trust host key: %v", err)
	}

	// Update with new key (same host)
	if err := s.GitService.TrustHostKey(ctx, fingerprint, "github.com", testHostKeyFP("newfp")); err != nil {
		t.Fatalf("failed to update host key: %v", err)
	}

	hosts, err := s.GitService.GetTrustedHosts(ctx, fingerprint)
	if err != nil {
		t.Fatalf("failed to list trusted hosts: %v", err)
	}
	if len(hosts) != 1 {
		t.Fatalf("expected 1 trusted host, got %d", len(hosts))
	}
	if hosts[0].HostKeyFingerprint != testHostKeyFP("newfp") {
		t.Errorf("expected updated fingerprint, got %s", hosts[0].HostKeyFingerprint)
	}
}

// ---------------------------------------------------------------------------
// Repository content hardening (regression: symlink file read / path escape)
// ---------------------------------------------------------------------------

func mustCreateUser(t *testing.T, s *Server, fingerprint string) {
	t.Helper()
	if err := s.Q.CreateUser(context.Background(), dbgen.CreateUserParams{
		Fingerprint:  fingerprint,
		PasswordHash: "hash",
		PublicKey:    "pk",
		GpgID:        &fingerprint,
	}); err != nil {
		t.Fatalf("failed to create user: %v", err)
	}
}

func TestSyncDatabase_IgnoresSymlinksAndOversizedFiles(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	fp := "symlink-fp"
	mustCreateUser(t, s, fp)

	repoDir := filepath.Join(t.TempDir(), "repo")
	if err := os.MkdirAll(repoDir, 0700); err != nil {
		t.Fatalf("create repo dir: %v", err)
	}

	// A file outside the repo that an attacker would like the server to read.
	secretPath := filepath.Join(t.TempDir(), "secret.txt")
	if err := os.WriteFile(secretPath, []byte("top-secret"), 0600); err != nil {
		t.Fatalf("write secret: %v", err)
	}
	if err := os.Symlink(secretPath, filepath.Join(repoDir, "evil.gpg")); err != nil {
		t.Skipf("symlinks not supported on this platform: %v", err)
	}

	// A legitimate entry plus an oversized one.
	if err := os.WriteFile(filepath.Join(repoDir, "good.gpg"), []byte("good"), 0600); err != nil {
		t.Fatalf("write good entry: %v", err)
	}
	big := bytes.Repeat([]byte("x"), maxEntrySize+1)
	if err := os.WriteFile(filepath.Join(repoDir, "big.gpg"), big, 0600); err != nil {
		t.Fatalf("write oversized entry: %v", err)
	}

	staged, err := collectRepoEntries(repoDir)
	if err != nil {
		t.Fatalf("collectRepoEntries: %v", err)
	}
	count, err := s.GitService.syncDatabase(ctx, fp, staged)
	if err != nil {
		t.Fatalf("syncDatabase: %v", err)
	}
	if count != 1 {
		t.Fatalf("expected only the regular in-size entry to be imported, got %d", count)
	}

	entries, err := s.Q.ListEntries(ctx, fp)
	if err != nil {
		t.Fatalf("list entries: %v", err)
	}
	if len(entries) != 1 || entries[0].Path != "good" {
		t.Fatalf("expected only 'good', got %+v", entries)
	}

	// The symlink target must never be stored.
	if _, err := s.Q.GetEntry(ctx, dbgen.GetEntryParams{Fingerprint: fp, Path: "evil"}); err == nil {
		t.Fatal("symlinked file was imported into the database")
	}
}

func TestExportPasswordStore_SkipsUnsafePaths(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	fp := "export-fp"
	mustCreateUser(t, s, fp)

	// Simulate a legacy/buggy row that escaped path validation.
	for _, p := range []string{"../escaped", "good"} {
		if err := s.Q.UpsertEntry(ctx, dbgen.UpsertEntryParams{
			Fingerprint: fp,
			Path:        p,
			Content:     []byte("data"),
		}); err != nil {
			t.Fatalf("upsert entry %q: %v", p, err)
		}
	}

	root := t.TempDir()
	repoDir := filepath.Join(root, "repo")
	if err := os.MkdirAll(repoDir, 0700); err != nil {
		t.Fatalf("create repo dir: %v", err)
	}

	count, err := s.GitService.exportPasswordStore(ctx, fp, repoDir)
	if err != nil {
		t.Fatalf("exportPasswordStore: %v", err)
	}
	if count != 1 {
		t.Fatalf("expected only the safe entry to be exported, got %d", count)
	}

	if _, err := os.Stat(filepath.Join(root, "escaped.gpg")); err == nil {
		t.Fatal("unsafe entry escaped the repo directory")
	}
	if _, err := os.Stat(filepath.Join(repoDir, "good.gpg")); err != nil {
		t.Fatalf("expected good.gpg to be written: %v", err)
	}
}

// ---------------------------------------------------------------------------
// Git remote URL validation (#6)
// ---------------------------------------------------------------------------

func TestValidateRepoURL(t *testing.T) {
	t.Setenv("GIT_ALLOW_LOCAL_REPOS", "false")
	t.Setenv("GIT_ALLOW_PRIVATE_NETWORKS", "false")
	t.Setenv("GIT_ALLOW_INSECURE_HTTP", "false")

	valid := []string{
		"https://203.0.113.10/user/repo.git",
		"https://github.com/user/repo.git",
		"ssh://git@203.0.113.10/user/repo.git",
		"git@203.0.113.10:user/repo.git",
	}
	for _, raw := range valid {
		if _, err := validateRepoURL(raw); err != nil {
			t.Errorf("expected %q to be valid, got %v", raw, err)
		}
	}

	invalid := []string{
		"",
		"file:///tmp/repo.git",
		"http://203.0.113.10/repo.git",
		"ftp://203.0.113.10/repo.git",
		"https://user:pass@203.0.113.10/repo.git",
		"https://127.0.0.1/repo.git",
		"https://localhost/repo.git",
		"https://10.1.2.3/repo.git",
		"https://169.254.169.254/latest/meta-data",
		"https://[::1]/repo.git",
		"ssh://git@127.0.0.1/repo.git",
		"git@127.0.0.1:repo.git",
		"not a url",
	}
	for _, raw := range invalid {
		if _, err := validateRepoURL(raw); err == nil {
			t.Errorf("expected %q to be rejected", raw)
		}
	}
}

func TestValidateRepoURLOptIns(t *testing.T) {
	t.Run("file remotes", func(t *testing.T) {
		t.Setenv("GIT_ALLOW_LOCAL_REPOS", "true")
		if _, err := validateRepoURL("file:///tmp/repo.git"); err != nil {
			t.Fatalf("expected file:// to be allowed, got %v", err)
		}
	})

	t.Run("private networks", func(t *testing.T) {
		t.Setenv("GIT_ALLOW_PRIVATE_NETWORKS", "true")
		for _, raw := range []string{
			"https://127.0.0.1/repo.git",
			"https://10.1.2.3/repo.git",
			"git@192.168.1.10:repo.git",
		} {
			if _, err := validateRepoURL(raw); err != nil {
				t.Fatalf("expected %q to be allowed, got %v", raw, err)
			}
		}
	})

	t.Run("insecure http", func(t *testing.T) {
		t.Setenv("GIT_ALLOW_INSECURE_HTTP", "true")
		if _, err := validateRepoURL("http://203.0.113.10/repo.git"); err != nil {
			t.Fatalf("expected http:// to be allowed, got %v", err)
		}
	})
}

func TestValidateGitBranch(t *testing.T) {
	for _, branch := range []string{"HEAD", "main", "feature/x", "release-1.0"} {
		if err := validateGitBranch(branch); err != nil {
			t.Errorf("expected %q to be valid, got %v", branch, err)
		}
	}
	for _, branch := range []string{"", "../x", "a..b", "/main", "main/", "a b", "a;b", "a\nb"} {
		if err := validateGitBranch(branch); err == nil {
			t.Errorf("expected %q to be rejected", branch)
		}
	}
}

func TestGitServiceConfigureRejectsUnsafeURL(t *testing.T) {
	t.Setenv("GIT_ALLOW_LOCAL_REPOS", "false")
	t.Setenv("GIT_ALLOW_PRIVATE_NETWORKS", "false")

	s := newTestServer(t)
	fp := "cfg-reject-fp"
	mustCreateUser(t, s, fp)

	for _, raw := range []string{
		"file:///etc/passwd",
		"https://127.0.0.1/repo.git",
		"https://user:pass@203.0.113.10/repo.git",
	} {
		if err := s.GitService.Configure(context.Background(), fp, raw, "", "", "https", "HEAD"); err == nil {
			t.Errorf("expected Configure(%q) to fail", raw)
		}
	}
}

func TestValidateRepoURLRejectsLocalPathTricks(t *testing.T) {
	t.Setenv("GIT_ALLOW_LOCAL_REPOS", "false")
	t.Setenv("GIT_ALLOW_PRIVATE_NETWORKS", "false")

	for _, raw := range []string{
		// go-git treats these as local paths, not scp-like remotes.
		"x@/../../../../data/git-repos/victim/evil/z:/..",
		"git@/tmp/repo:x",
		"git@host/with/slash:repo.git",
		`git@host\x:repo.git`,
		"git@-oProxyCommand=x:repo.git",
		"git@ho st:repo.git",
		"https://github.com/user/\nrepo.git",
	} {
		if _, err := validateRepoURL(raw); err == nil {
			t.Errorf("expected %q to be rejected", raw)
		}
	}
}

func TestIsDisallowedRepoIP(t *testing.T) {
	for _, raw := range []string{
		"127.0.0.1", "10.0.0.1", "172.16.0.1", "192.168.1.1", "169.254.169.254",
		"100.100.100.200", "100.64.0.1", "198.18.0.1", "240.0.0.1", "255.255.255.255",
		"0.0.0.0", "::1", "fe80::1", "fc00::1", "64:ff9b::a00:1", "::ffff:127.0.0.1",
	} {
		if !isDisallowedRepoIP(net.ParseIP(raw)) {
			t.Errorf("expected %s to be disallowed", raw)
		}
	}
	for _, raw := range []string{"203.0.113.10", "140.82.112.3", "2606:4700::1111"} {
		if isDisallowedRepoIP(net.ParseIP(raw)) {
			t.Errorf("expected %s to be allowed", raw)
		}
	}
}

func TestCheckRemoteAddr(t *testing.T) {
	t.Setenv("GIT_ALLOW_PRIVATE_NETWORKS", "false")
	if err := checkRemoteAddr("127.0.0.1:443"); err == nil {
		t.Error("expected loopback connection to be rejected")
	}
	if err := checkRemoteAddr("[::1]:22"); err == nil {
		t.Error("expected IPv6 loopback connection to be rejected")
	}
	if err := checkRemoteAddr("203.0.113.10:443"); err != nil {
		t.Errorf("expected public address to be allowed, got %v", err)
	}

	t.Setenv("GIT_ALLOW_PRIVATE_NETWORKS", "true")
	if err := checkRemoteAddr("127.0.0.1:443"); err != nil {
		t.Errorf("expected opt-in to allow loopback, got %v", err)
	}
}

func TestGitHTTPTransportRejectsPrivateAddressAtConnect(t *testing.T) {
	t.Setenv("GIT_ALLOW_PRIVATE_NETWORKS", "false")
	t.Setenv("GIT_ALLOW_INSECURE_HTTP", "true")

	var hits atomic.Int32
	remote := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		http.NotFound(w, r)
	}))
	defer remote.Close()

	// Whatever a name resolves to at connect time (DNS rebinding, redirects),
	// the git HTTP client must refuse to reach a loopback address.
	client := newGitHTTPClient()
	resp, err := client.Get(remote.URL + "/info/refs")
	if err == nil {
		_ = resp.Body.Close()
		t.Fatal("expected connection to loopback to be refused")
	}
	if hits.Load() != 0 {
		t.Fatal("remote must not be contacted")
	}

	t.Setenv("GIT_ALLOW_PRIVATE_NETWORKS", "true")
	resp, err = client.Get(remote.URL + "/info/refs")
	if err != nil {
		t.Fatalf("expected opt-in to allow loopback, got %v", err)
	}
	_ = resp.Body.Close()
	if hits.Load() != 1 {
		t.Fatalf("expected one request, got %d", hits.Load())
	}
}

// testHostKeyFP returns a well-formed SHA256 host key fingerprint for tests.
func testHostKeyFP(seed string) string {
	return "SHA256:" + (seed + strings.Repeat("A", 43))[:43]
}

func TestTrustHostKeyValidatesFingerprint(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	fp := "hostkey-fp"
	mustCreateUser(t, s, fp)

	for _, bad := range []string{"", "nope", "SHA256:short", "MD5:aa:bb", "SHA256:" + strings.Repeat("A", 44)} {
		if err := s.GitService.TrustHostKey(ctx, fp, "github.com", bad); err == nil {
			t.Errorf("expected fingerprint %q to be rejected", bad)
		}
	}
	good := "SHA256:" + strings.Repeat("A", 43)
	if err := s.GitService.TrustHostKey(ctx, fp, "github.com:22", good); err != nil {
		t.Fatalf("expected valid fingerprint to be accepted: %v", err)
	}
}

func TestReadRegularFileRefusesSymlink(t *testing.T) {
	dir := t.TempDir()
	secret := filepath.Join(dir, "secret.key")
	if err := os.WriteFile(secret, []byte("top-secret"), 0600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, ".gpg-id")
	if err := os.Symlink(secret, link); err != nil {
		t.Skipf("symlinks not supported: %v", err)
	}
	if _, err := readRegularFile(link, 4096); err == nil {
		t.Fatal("expected symlinked .gpg-id to be refused")
	}
	if data, err := readRegularFile(secret, 4096); err != nil || string(data) != "top-secret" {
		t.Fatalf("expected regular file to be read, got %q, %v", data, err)
	}
	if _, err := readRegularFile(secret, 4); err == nil {
		t.Fatal("expected oversized file to be refused")
	}
}

func TestSyncDatabaseRefusesEmptyRepo(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()
	fp := "empty-repo-fp"
	mustCreateUser(t, s, fp)

	if err := s.Q.UpsertEntry(ctx, dbgen.UpsertEntryParams{
		Fingerprint: fp,
		Path:        "keep",
		Content:     []byte("data"),
	}); err != nil {
		t.Fatalf("seed entry: %v", err)
	}

	repoDir := t.TempDir() // empty repository (only an empty dir)
	staged, err := collectRepoEntries(repoDir)
	if err != nil {
		t.Fatalf("collectRepoEntries: %v", err)
	}
	if _, err := s.GitService.syncDatabase(ctx, fp, staged); err == nil {
		t.Fatal("expected empty repository to be refused")
	}

	entries, err := s.Q.ListEntries(ctx, fp)
	if err != nil {
		t.Fatalf("list entries: %v", err)
	}
	if len(entries) != 1 || entries[0].Path != "keep" {
		t.Fatalf("local entries should be preserved, got %+v", entries)
	}
}

func TestValidateRepoURLAllowedHosts(t *testing.T) {
	t.Setenv("GIT_ALLOWED_HOSTS", "github.com,example.com")

	for _, raw := range []string{
		"https://github.com/user/repo.git",
		"https://sub.example.com/user/repo.git",
	} {
		if _, err := validateRepoURL(raw); err != nil {
			t.Errorf("expected %q to be allowed, got %v", raw, err)
		}
	}
	for _, raw := range []string{
		"https://gitlab.com/user/repo.git",
		"https://example.net/user/repo.git",
		"https://203.0.113.10/user/repo.git",
	} {
		if _, err := validateRepoURL(raw); err == nil {
			t.Errorf("expected %q to be rejected by GIT_ALLOWED_HOSTS", raw)
		}
	}
}
