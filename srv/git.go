package srv

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/go-git/go-git/v5"
	gitconfig "github.com/go-git/go-git/v5/config"
	"github.com/go-git/go-git/v5/plumbing"
	"github.com/go-git/go-git/v5/plumbing/object"
	"github.com/go-git/go-git/v5/plumbing/transport"
	gitclient "github.com/go-git/go-git/v5/plumbing/transport/client"
	httptransport "github.com/go-git/go-git/v5/plumbing/transport/http"
	gossh "github.com/go-git/go-git/v5/plumbing/transport/ssh"
	"golang.org/x/crypto/ssh"

	"github.com/johnwmail/webpass/db/dbgen"
)

// ---------------------------------------------------------------------------
// Error types for SSH host key verification
// ---------------------------------------------------------------------------

// HostKeyUnknownError is returned when the host key is not yet trusted.
type HostKeyUnknownError struct {
	Host        string
	Port        int
	Fingerprint string
}

func (e *HostKeyUnknownError) Error() string {
	return fmt.Sprintf("host key unknown: %s fingerprint %s", e.Host, e.Fingerprint)
}

// HostKeyChangedError is returned when the host key has changed since last trust.
type HostKeyChangedError struct {
	Host           string
	Port           int
	OldFingerprint string
	NewFingerprint string
}

func (e *HostKeyChangedError) Error() string {
	return fmt.Sprintf("host key changed for %s: was %s, now %s", e.Host, e.OldFingerprint, e.NewFingerprint)
}

// SyncConflictError means push or pull would discard changes that were not
// part of the last successful sync. Callers may retry with force=true after
// confirming with the user.
type SyncConflictError struct {
	Reason  string `json:"reason"`
	Message string `json:"message"`
}

func (e *SyncConflictError) Error() string { return e.Message }

// syncEntry is a single encrypted entry as stored in the DB or exported to
// the repository (path without the .gpg suffix).
type syncEntry struct {
	path    string
	content []byte
	updated time.Time
}

func entryContentHash(content []byte) string {
	sum := sha256.Sum256(content)
	return hex.EncodeToString(sum[:])
}

// hashSyncEntries returns a stable digest of the entry set. The same encoding
// is used for local DB entries and repository .gpg files so the two can be
// compared without decrypting anything.
func hashSyncEntries(entries []syncEntry) string {
	sorted := make([]syncEntry, len(entries))
	copy(sorted, entries)
	sort.Slice(sorted, func(i, j int) bool { return sorted[i].path < sorted[j].path })

	h := sha256.New()
	for _, e := range sorted {
		_, _ = fmt.Fprintf(h, "%d:%s:%d:", len(e.path), e.path, len(e.content))
		_, _ = h.Write(e.content)
	}
	return hex.EncodeToString(h.Sum(nil))
}

func (g *GitService) localSyncEntries(ctx context.Context, fingerprint string) ([]syncEntry, error) {
	rows, err := g.q.ListEntriesContent(ctx, fingerprint)
	if err != nil {
		return nil, err
	}
	entries := make([]syncEntry, 0, len(rows))
	for _, row := range rows {
		entry := syncEntry{path: row.Path, content: row.Content}
		if row.Updated != nil {
			entry.updated = *row.Updated
		}
		entries = append(entries, entry)
	}
	return entries, nil
}

// updateSyncState records the remote commit and entry snapshot that local
// state now matches, including the per-path base used for 3-way merges.
func (g *GitService) updateSyncState(ctx context.Context, fingerprint, commit, entriesHash string, entries []syncEntry) {
	tx, err := g.db.BeginTx(ctx, nil)
	if err != nil {
		slog.Warn("git sync: failed to begin state update", "fingerprint", fingerprint, "error", err)
		return
	}
	defer func() { _ = tx.Rollback() }()
	qtx := g.q.WithTx(tx)

	if err := qtx.UpdateGitSyncState(ctx, dbgen.UpdateGitSyncStateParams{
		LastSyncedCommit:      commit,
		LastSyncedEntriesHash: entriesHash,
		Fingerprint:           fingerprint,
	}); err != nil {
		slog.Warn("git sync: failed to record sync state", "fingerprint", fingerprint, "error", err)
		return
	}
	if err := qtx.DeleteGitSyncBase(ctx, fingerprint); err != nil {
		slog.Warn("git sync: failed to reset merge base", "fingerprint", fingerprint, "error", err)
		return
	}
	for _, entry := range entries {
		if err := qtx.UpsertGitSyncBase(ctx, dbgen.UpsertGitSyncBaseParams{
			Fingerprint: fingerprint,
			Path:        entry.path,
			ContentHash: entryContentHash(entry.content),
		}); err != nil {
			slog.Warn("git sync: failed to record merge base entry", "fingerprint", fingerprint, "path", entry.path, "error", err)
			return
		}
	}
	if err := tx.Commit(); err != nil {
		slog.Warn("git sync: failed to commit state update", "fingerprint", fingerprint, "error", err)
	}
}

// logSyncFailure records a failed operation without leaking credentials and
// with a fresh context so a cancelled request still leaves an audit trail.
func (g *GitService) logSyncFailure(fingerprint, operation, token string, err error) {
	msg := err.Error()
	if token != "" {
		msg = strings.ReplaceAll(msg, token, "[redacted]")
	}
	if len(msg) > 500 {
		msg = msg[:500] + "..."
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	changed := int64(0)
	if logErr := g.q.LogGitSync(ctx, dbgen.LogGitSyncParams{
		Fingerprint:    fingerprint,
		Operation:      operation,
		Status:         "failed",
		Message:        &msg,
		EntriesChanged: &changed,
	}); logErr != nil {
		slog.Warn("git sync: failed to record failure", "fingerprint", fingerprint, "error", logErr)
	}
}

func (g *GitService) logSyncSuccess(ctx context.Context, fingerprint, operation, message string, changed int) {
	entriesChanged := int64(changed)
	if err := g.q.LogGitSync(ctx, dbgen.LogGitSyncParams{
		Fingerprint:    fingerprint,
		Operation:      operation,
		Status:         "success",
		Message:        &message,
		EntriesChanged: &entriesChanged,
	}); err != nil {
		slog.Warn("log git sync failed", "error", err)
	}
}

// GitService handles git operations for password store sync
type GitService struct {
	dbPath    string
	db        *sql.DB
	q         *dbgen.Queries
	repoRoot  string   // base directory for .password-store repos
	repoLocks sync.Map // fingerprint -> *sync.Mutex guarding that user's repo dir
}

// SyncStatus represents the current sync status
type SyncStatus struct {
	Configured         bool   `json:"configured"`
	RepoURL            string `json:"repo_url,omitempty"`
	Branch             string `json:"branch,omitempty"`
	AuthType           string `json:"auth_type,omitempty"`
	HasEncryptedPat    bool   `json:"has_encrypted_pat"`
	HasEncryptedSSHKey bool   `json:"has_encrypted_ssh_key"`
	SuccessCount       int64  `json:"success_count"`
	FailedCount        int64  `json:"failed_count"`
}

// PullResult represents the result of a pull operation
type PullResult struct {
	Status         string `json:"status"`
	Operation      string `json:"operation"`
	EntriesChanged int    `json:"entries_changed"`
	Message        string `json:"message"`
}

// NewGitService creates a new GitService
func NewGitService(dbPath string, database *sql.DB, q *dbgen.Queries, repoRoot string) *GitService {
	installGitHTTPTransport()
	return &GitService{
		dbPath:   dbPath,
		db:       database,
		q:        q,
		repoRoot: repoRoot,
	}
}

// lockRepo serializes git operations for one user without blocking others.
func (g *GitService) lockRepo(fingerprint string) func() {
	m, _ := g.repoLocks.LoadOrStore(fingerprint, &sync.Mutex{})
	mu := m.(*sync.Mutex)
	mu.Lock()
	return mu.Unlock
}

// ---------------------------------------------------------------------------
// Network transport (connect-time SSRF checks and timeouts)
// ---------------------------------------------------------------------------

var installGitHTTPTransportOnce sync.Once

// installGitHTTPTransport replaces go-git's default HTTP(S) client with one
// that checks every address it actually connects to. This covers DNS
// rebinding and redirects to internal hosts, which a check of the configured
// URL alone cannot.
func installGitHTTPTransport() {
	installGitHTTPTransportOnce.Do(func() {
		gitTransport := httptransport.NewClient(newGitHTTPClient())
		gitclient.InstallProtocol("https", gitTransport)
		gitclient.InstallProtocol("http", gitTransport)
	})
}

func newGitHTTPClient() *http.Client {
	dialer := &net.Dialer{
		Timeout:   30 * time.Second,
		KeepAlive: 30 * time.Second,
		Control:   gitDialControl,
	}
	return &http.Client{Transport: &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		DialContext:           dialer.DialContext,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          10,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: 60 * time.Second,
	}}
}

// gitDialControl rejects connections to disallowed addresses at connect time.
// A configured HTTP(S) proxy on a private address also needs
// GIT_ALLOW_PRIVATE_NETWORKS.
func gitDialControl(_, address string, _ syscall.RawConn) error {
	return checkRemoteAddr(address)
}

func checkRemoteAddr(address string) error {
	if envBool("GIT_ALLOW_PRIVATE_NETWORKS") {
		return nil
	}
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		host = address
	}
	ip := net.ParseIP(host)
	if ip == nil || isDisallowedRepoIP(ip) {
		return fmt.Errorf("git remote address %s is not allowed", host)
	}
	return nil
}

// ---------------------------------------------------------------------------
// Remote URL validation (SSRF / credential-leak protection)
// ---------------------------------------------------------------------------

var gitBranchPattern = regexp.MustCompile(`^[A-Za-z0-9._/-]{1,255}$`)

func envBool(name string) bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv(name))) {
	case "1", "true", "yes", "on":
		return true
	default:
		return false
	}
}

// allowedGitHosts returns the GIT_ALLOWED_HOSTS allowlist, if configured.
// Entries match the host itself or any subdomain (e.g. "github.com" also
// allows "gist.github.com").
func allowedGitHosts() []string {
	raw := strings.TrimSpace(os.Getenv("GIT_ALLOWED_HOSTS"))
	if raw == "" {
		return nil
	}
	var hosts []string
	for _, entry := range strings.Split(raw, ",") {
		entry = strings.TrimPrefix(strings.ToLower(strings.TrimSpace(entry)), ".")
		if entry != "" {
			hosts = append(hosts, entry)
		}
	}
	return hosts
}

func hostMatchesAny(host string, allowed []string) bool {
	for _, entry := range allowed {
		if host == entry || strings.HasSuffix(host, "."+entry) {
			return true
		}
	}
	return false
}

// extraDisallowedRepoNets are non-public ranges not covered by net.IP helpers.
var extraDisallowedRepoNets = func() []*net.IPNet {
	var nets []*net.IPNet
	for _, cidr := range []string{
		"100.64.0.0/10", // carrier-grade NAT (also some cloud metadata, Tailscale)
		"192.0.0.0/24",  // IETF protocol assignments
		"198.18.0.0/15", // benchmarking
		"240.0.0.0/4",   // reserved
		"64:ff9b::/96",  // NAT64 (can map to private IPv4)
		"64:ff9b:1::/48",
		"2002::/16", // 6to4 (can embed private IPv4)
	} {
		_, n, err := net.ParseCIDR(cidr)
		if err != nil {
			panic(err)
		}
		nets = append(nets, n)
	}
	return nets
}()

// isDisallowedRepoIP reports whether an address belongs to a range that should
// not be reachable through user-controlled git remotes (loopback, private,
// link-local, metadata endpoints, multicast, unspecified, reserved).
func isDisallowedRepoIP(ip net.IP) bool {
	if ip.IsLoopback() || ip.IsPrivate() || ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() || ip.IsInterfaceLocalMulticast() ||
		ip.IsUnspecified() || ip.IsMulticast() {
		return true
	}
	if v4 := ip.To4(); v4 != nil && v4.Equal(net.IPv4bcast) {
		return true
	}
	for _, n := range extraDisallowedRepoNets {
		if n.Contains(ip) {
			return true
		}
	}
	return false
}

// repoHostPattern restricts scp-like hosts to plain DNS names or IPv4
// literals, so go-git cannot reinterpret the URL as a local path.
var repoHostPattern = regexp.MustCompile(`^[A-Za-z0-9]([A-Za-z0-9.-]{0,252}[A-Za-z0-9])?$`)

func checkRepoHost(host string, allowPrivate bool) error {
	host = strings.TrimSuffix(strings.ToLower(strings.TrimSpace(host)), ".")
	if host == "" {
		return fmt.Errorf("repo URL is missing a host")
	}
	if allowed := allowedGitHosts(); len(allowed) > 0 && !hostMatchesAny(host, allowed) {
		return fmt.Errorf("repo host %q is not in GIT_ALLOWED_HOSTS", host)
	}
	if allowPrivate {
		return nil
	}
	if host == "localhost" || strings.HasSuffix(host, ".localhost") ||
		strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".internal") {
		return fmt.Errorf("repo host %q is not allowed", host)
	}
	if ip := net.ParseIP(host); ip != nil {
		if isDisallowedRepoIP(ip) {
			return fmt.Errorf("repo host %q is not allowed", host)
		}
		return nil
	}

	// Resolve names so that e.g. "evil.example" pointing at 127.0.0.1 is
	// rejected early with a clear error. Lookup errors are not fatal here:
	// the connect-time checks (gitDialControl / knownHostsCallback) still
	// reject private addresses, and this keeps tests/offline installs working.
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	addrs, err := net.DefaultResolver.LookupIPAddr(ctx, host)
	if err != nil {
		return nil
	}
	for _, addr := range addrs {
		if isDisallowedRepoIP(addr.IP) {
			return fmt.Errorf("repo host %q resolves to a private address", host)
		}
	}
	return nil
}

// validateRepoURL validates a git remote URL before it is stored and later
// fetched server-side. file:// and private-network targets are opt-in via
// GIT_ALLOW_LOCAL_REPOS / GIT_ALLOW_PRIVATE_NETWORKS so that self-hosted
// deployments can still sync to a LAN Gitea.
func validateRepoURL(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", fmt.Errorf("repo URL is required")
	}

	allowLocal := envBool("GIT_ALLOW_LOCAL_REPOS")
	allowPrivate := envBool("GIT_ALLOW_PRIVATE_NETWORKS")
	allowHTTP := envBool("GIT_ALLOW_INSECURE_HTTP")

	if strings.ContainsAny(raw, " \t\r\n\\") {
		return "", fmt.Errorf("invalid repo URL")
	}

	// scp-like syntax: git@host:path
	if !strings.Contains(raw, "://") {
		at := strings.Index(raw, "@")
		colon := strings.Index(raw, ":")
		if at <= 0 || colon <= at+1 {
			return "", fmt.Errorf("unsupported repo URL; use https://, ssh:// or git@host:path")
		}
		host := raw[at+1 : colon]
		if !repoHostPattern.MatchString(host) {
			return "", fmt.Errorf("invalid repo host")
		}
		if err := checkRepoHost(host, allowPrivate); err != nil {
			return "", err
		}
		if err := checkGitEndpoint(raw, host, "ssh"); err != nil {
			return "", err
		}
		return raw, nil
	}

	u, err := url.Parse(raw)
	if err != nil {
		// url.Parse errors echo the input, which may contain a token.
		return "", fmt.Errorf("invalid repo URL")
	}

	scheme := strings.ToLower(u.Scheme)
	switch scheme {
	case "https":
		// Credentials belong in the (encrypted) PAT, never in the URL.
		if u.User != nil {
			return "", fmt.Errorf("repo URL must not contain credentials; use a token instead")
		}
	case "http":
		if !allowHTTP {
			return "", fmt.Errorf("insecure http repo URLs are not allowed; use https")
		}
		if u.User != nil {
			return "", fmt.Errorf("repo URL must not contain credentials; use a token instead")
		}
	case "ssh", "git+ssh":
		// ssh://git@host/... is the standard form; only a password is unsafe.
		if u.User != nil {
			if _, hasPassword := u.User.Password(); hasPassword {
				return "", fmt.Errorf("repo URL must not contain a password; use an SSH key instead")
			}
		}
	case "file":
		if !allowLocal {
			return "", fmt.Errorf("local file repo URLs are not allowed")
		}
		return raw, nil
	default:
		return "", fmt.Errorf("unsupported repo URL scheme %q", u.Scheme)
	}

	host := u.Hostname()
	if host == "" {
		return "", fmt.Errorf("repo URL is missing a host")
	}
	if err := checkRepoHost(host, allowPrivate); err != nil {
		return "", err
	}
	protocol := scheme
	if scheme == "git+ssh" {
		protocol = "ssh"
	}
	if err := checkGitEndpoint(raw, host, protocol); err != nil {
		return "", err
	}
	return raw, nil
}

// checkGitEndpoint verifies that go-git parses the URL the same way the
// validator did (protocol and host), so it cannot fall back to a local path.
func checkGitEndpoint(raw, host, protocol string) error {
	ep, err := transport.NewEndpoint(raw)
	if err != nil {
		return fmt.Errorf("invalid repo URL")
	}
	if ep.Protocol != protocol || !strings.EqualFold(ep.Host, host) {
		return fmt.Errorf("unsupported repo URL")
	}
	return nil
}

func validateGitBranch(branch string) error {
	if branch == "" {
		return fmt.Errorf("branch is required")
	}
	if !gitBranchPattern.MatchString(branch) || strings.Contains(branch, "..") ||
		strings.HasPrefix(branch, "/") || strings.HasSuffix(branch, "/") {
		return fmt.Errorf("invalid branch name")
	}
	return nil
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

// Configure sets up git sync for a user
func (g *GitService) Configure(ctx context.Context, fingerprint, repoURL, encryptedPAT, encryptedSSHKey, authType, branch string) error {
	repoURL, err := validateRepoURL(repoURL)
	if err != nil {
		return err
	}
	if err := validateGitBranch(branch); err != nil {
		return err
	}
	if authType != "https" && authType != "ssh" {
		return fmt.Errorf("unsupported auth type %q", authType)
	}

	if err := g.q.UpsertGitConfig(ctx, dbgen.UpsertGitConfigParams{
		Fingerprint:     fingerprint,
		RepoUrl:         repoURL,
		Branch:          branch,
		EncryptedPat:    encryptedPAT,
		EncryptedSshKey: encryptedSSHKey,
		AuthType:        authType,
	}); err != nil {
		return fmt.Errorf("save config: %w", err)
	}

	slog.Info("git sync configured", "fingerprint", fingerprint, "repo", repoURL, "branch", branch, "auth", authType)
	return nil
}

// GetStatus returns current sync status
func (g *GitService) GetStatus(ctx context.Context, fingerprint string) (*SyncStatus, error) {
	row, err := g.q.GetGitSyncStatus(ctx, fingerprint)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return &SyncStatus{Configured: false}, nil
		}
		return nil, err
	}

	return &SyncStatus{
		Configured:         true,
		RepoURL:            row.RepoUrl,
		Branch:             row.Branch,
		AuthType:           row.AuthType,
		HasEncryptedPat:    row.EncryptedPat != "",
		HasEncryptedSSHKey: row.EncryptedSshKey != "",
		SuccessCount:       row.SuccessCount,
		FailedCount:        row.FailedCount,
	}, nil
}

// ---------------------------------------------------------------------------
// Known Hosts Management
// ---------------------------------------------------------------------------

// sshFingerprintPattern matches ssh.FingerprintSHA256 output.
var sshFingerprintPattern = regexp.MustCompile(`^SHA256:[A-Za-z0-9+/]{43}$`)

// TrustHostKey stores a trusted host key fingerprint
func (g *GitService) TrustHostKey(ctx context.Context, fingerprint, hostname, hostKeyFingerprint string) error {
	if !sshFingerprintPattern.MatchString(hostKeyFingerprint) {
		return fmt.Errorf("invalid host key fingerprint")
	}
	// Strip port if present for storage
	host, _, err := net.SplitHostPort(hostname)
	if err != nil {
		host = hostname
	}
	if host == "" || len(host) > 253 {
		return fmt.Errorf("invalid hostname")
	}
	return g.q.UpsertKnownHost(ctx, dbgen.UpsertKnownHostParams{
		Fingerprint:        fingerprint,
		Hostname:           host,
		HostKeyFingerprint: hostKeyFingerprint,
	})
}

// GetTrustedHosts lists all trusted hosts for a user
func (g *GitService) GetTrustedHosts(ctx context.Context, fingerprint string) ([]dbgen.GitKnownHost, error) {
	return g.q.ListKnownHosts(ctx, fingerprint)
}

// DeleteTrustedHost removes a trusted host
func (g *GitService) DeleteTrustedHost(ctx context.Context, fingerprint, hostname string) error {
	return g.q.DeleteKnownHost(ctx, dbgen.DeleteKnownHostParams{
		Fingerprint: fingerprint,
		Hostname:    hostname,
	})
}

// ---------------------------------------------------------------------------
// Auth Method Factory
// ---------------------------------------------------------------------------

// authFor creates the appropriate transport.AuthMethod based on auth type
func (g *GitService) authFor(ctx context.Context, fingerprint, token, authType string) (transport.AuthMethod, error) {
	switch authType {
	case "ssh":
		// token is the PEM-encoded SSH private key (decrypted by browser)
		// Default user is "git" (standard for GitHub/GitLab/Gitea)
		publicKeys, err := gossh.NewPublicKeys("git", []byte(token), "")
		if err != nil {
			return nil, fmt.Errorf("ssh auth: %w", err)
		}
		// Set up TOFU host key callback
		publicKeys.HostKeyCallback = g.knownHostsCallback(ctx, fingerprint)
		return sshAuthWithTimeout{publicKeys}, nil
	default:
		return &httptransport.BasicAuth{
			Username: "token",
			Password: token,
		}, nil
	}
}

// sshAuthWithTimeout bounds the SSH connect and handshake time.
type sshAuthWithTimeout struct {
	*gossh.PublicKeys
}

func (a sshAuthWithTimeout) ClientConfig() (*ssh.ClientConfig, error) {
	cfg, err := a.PublicKeys.ClientConfig()
	if err != nil {
		return nil, err
	}
	cfg.Timeout = 30 * time.Second
	return cfg, nil
}

// knownHostsCallback returns an ssh.HostKeyCallback that checks the DB for known hosts.
// It runs before any credentials are sent, so it also enforces the
// connect-time address policy for SSH remotes.
func (g *GitService) knownHostsCallback(ctx context.Context, fingerprint string) ssh.HostKeyCallback {
	return func(hostname string, remote net.Addr, key ssh.PublicKey) error {
		if remote != nil {
			if err := checkRemoteAddr(remote.String()); err != nil {
				return err
			}
		}
		fp := ssh.FingerprintSHA256(key)

		host, _, err := net.SplitHostPort(hostname)
		if err != nil {
			host = hostname
		}

		known, err := g.q.GetKnownHost(ctx, dbgen.GetKnownHostParams{
			Fingerprint: fingerprint,
			Hostname:    host,
		})
		if err != nil {
			if errors.Is(err, sql.ErrNoRows) {
				return &HostKeyUnknownError{
					Host:        host,
					Port:        22,
					Fingerprint: fp,
				}
			}
			return fmt.Errorf("lookup known host: %w", err)
		}

		if known.HostKeyFingerprint != fp {
			return &HostKeyChangedError{
				Host:           host,
				Port:           22,
				OldFingerprint: known.HostKeyFingerprint,
				NewFingerprint: fp,
			}
		}

		return nil
	}
}

// ---------------------------------------------------------------------------
// Git Operations - One-Way Sync
// ---------------------------------------------------------------------------

// maxEntrySize bounds a single entry file read from a cloned repo during pull.
// It mirrors the 1 MB per-entry limit enforced by the HTTP import/put handlers.
const maxEntrySize = 1 << 20

// readRegularFile reads a small file from a checked-out repository. Symlinks
// and special files are refused: a malicious remote could otherwise point
// e.g. ".gpg-id" at a server file and have it pushed back to the remote.
func readRegularFile(path string, maxBytes int64) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, fmt.Errorf("%s is not a regular file", filepath.Base(path))
	}
	if info.Size() > maxBytes {
		return nil, fmt.Errorf("%s is too large", filepath.Base(path))
	}
	return os.ReadFile(path)
}

// cleanupRepoDir deletes the fingerprint directory completely
func (g *GitService) cleanupRepoDir(fingerprint string) error {
	repoDir, err := g.repoDir(fingerprint)
	if err != nil {
		return err
	}
	if err := os.RemoveAll(repoDir); err != nil {
		return fmt.Errorf("cleanup repo dir: %w", err)
	}
	slog.Info("[CLEANUP] Deleted directory", "dir", repoDir)
	return nil
}

const (
	defaultMaxRepoMB     = 512
	repoSizePollInterval = 200 * time.Millisecond
)

// maxRepoFiles caps the number of files in a clone (a var so tests can lower it).
var maxRepoFiles = 100_000

var errRepoTooLarge = errors.New("remote repository is too large")

// maxRepoBytes returns the on-disk budget for one clone (pack + worktree),
// from GIT_MAX_REPO_MB (16-8192, default 512).
func maxRepoBytes() int64 {
	mb := int64(defaultMaxRepoMB)
	if raw := strings.TrimSpace(os.Getenv("GIT_MAX_REPO_MB")); raw != "" {
		if v, err := strconv.ParseInt(raw, 10, 64); err == nil && v >= 16 && v <= 8192 {
			mb = v
		} else {
			slog.Warn("invalid GIT_MAX_REPO_MB, using default", "value", raw, "default", defaultMaxRepoMB)
		}
	}
	return mb << 20
}

// shallowCloneOptions fetches only the tip of the configured branch (or the
// remote default when branch is "HEAD"): history is never needed (pull
// imports the worktree, push adds a commit on top of the tip), and it bounds
// both transfer size and time.
func shallowCloneOptions(url string, auth transport.AuthMethod, branch string) *git.CloneOptions {
	opts := &git.CloneOptions{
		URL:          url,
		Auth:         auth,
		Depth:        1,
		SingleBranch: true,
		Tags:         git.NoTags,
	}
	if branch != "" && branch != "HEAD" {
		opts.ReferenceName = plumbing.NewBranchReferenceName(branch)
	}
	return opts
}

// initBranch is the branch a brand-new empty remote is initialised with.
func initBranch(branch string) plumbing.ReferenceName {
	if branch != "" && branch != "HEAD" {
		return plumbing.NewBranchReferenceName(branch)
	}
	return plumbing.Master
}

// repoUsage walks dir and reports whether it exceeds the byte or file budget.
func repoUsage(dir string, limitBytes int64) (exceeded bool) {
	var bytes int64
	files := 0
	_ = filepath.WalkDir(dir, func(_ string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		files++
		if info, err := d.Info(); err == nil {
			bytes += info.Size()
		}
		if bytes > limitBytes || files > maxRepoFiles {
			exceeded = true
			return filepath.SkipAll
		}
		return nil
	})
	return exceeded
}

// runWithRepoLimit runs fn (a clone) and cancels it as soon as dir grows past
// limitBytes. go-git has no transfer size cap, so a hostile or huge remote
// could otherwise fill the disk; polling the destination works for every
// transport (https, ssh, file).
func runWithRepoLimit(ctx context.Context, dir string, limitBytes int64, fn func(context.Context) error) error {
	ctx, cancel := context.WithCancelCause(ctx)
	defer cancel(nil)

	done := make(chan struct{})
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		ticker := time.NewTicker(repoSizePollInterval)
		defer ticker.Stop()
		for {
			select {
			case <-done:
				return
			case <-ctx.Done():
				return
			case <-ticker.C:
				if repoUsage(dir, limitBytes) {
					cancel(errRepoTooLarge)
					return
				}
			}
		}
	}()

	err := fn(ctx)
	close(done)
	<-stopped
	// Catch growth between the last poll and completion.
	if errors.Is(context.Cause(ctx), errRepoTooLarge) || (err == nil && repoUsage(dir, limitBytes)) {
		return errRepoTooLarge
	}
	return err
}

// prepareSync loads the user's config, re-validates the stored remote URL
// against the current policy and builds the transport auth.
func (g *GitService) prepareSync(ctx context.Context, fingerprint, token string) (dbgen.GitConfig, transport.AuthMethod, string, error) {
	config, err := g.q.GetGitConfig(ctx, fingerprint)
	if err != nil {
		return config, nil, "", fmt.Errorf("get config: %w", err)
	}
	if token == "" {
		return config, nil, "", errors.New("git token required")
	}
	if _, err := validateRepoURL(config.RepoUrl); err != nil {
		return config, nil, "", fmt.Errorf("stored repo URL is no longer allowed: %w", err)
	}
	auth, err := g.authFor(ctx, fingerprint, token, config.AuthType)
	if err != nil {
		return config, nil, "", fmt.Errorf("auth setup: %w", err)
	}
	repoDir, err := g.repoDir(fingerprint)
	if err != nil {
		return config, nil, "", err
	}
	if err := g.cleanupRepoDir(fingerprint); err != nil {
		return config, nil, "", err
	}
	return config, auth, repoDir, nil
}

// Push exports local DB to git and pushes to remote (one-way sync).
//
// Without force it refuses to overwrite a remote that changed since the last
// sync, or that already contains different entries without a known baseline.
// The push itself is compare-and-swap against the cloned tip so a concurrent
// push cannot be silently overwritten.
func (g *GitService) Push(ctx context.Context, fingerprint, token string, force bool) (result *PullResult, err error) {
	defer g.lockRepo(fingerprint)()
	defer func() {
		if err != nil {
			g.logSyncFailure(fingerprint, "push", token, err)
		}
	}()

	slog.Info("[PUSH] Starting git push", "fingerprint", fingerprint)
	config, auth, repoDir, err := g.prepareSync(ctx, fingerprint, token)
	if err != nil {
		return nil, err
	}
	defer func() {
		if err := g.cleanupRepoDir(fingerprint); err != nil {
			slog.Warn("[PUSH] cleanup failed", "fingerprint", fingerprint, "error", err)
		}
	}()

	localEntries, err := g.localSyncEntries(ctx, fingerprint)
	if err != nil {
		return nil, fmt.Errorf("list entries: %w", err)
	}
	localHash := hashSyncEntries(localEntries)

	if err := os.MkdirAll(repoDir, 0700); err != nil {
		return nil, fmt.Errorf("create dir: %w", err)
	}

	slog.Info("[PUSH] Cloning remote to get history", "url", config.RepoUrl)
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
		// Only an empty remote may be re-initialized. Any other failure
		// (network, auth, rate limiting) must not lead to a force-push that
		// replaces the remote history.
		if !errors.Is(cloneErr, transport.ErrEmptyRemoteRepository) {
			return nil, fmt.Errorf("git clone: %w", cloneErr)
		}
		slog.Info("[PUSH] Remote empty, initializing fresh repo")
		repo, err = git.PlainInitWithOptions(repoDir, &git.PlainInitOptions{
			InitOptions: git.InitOptions{DefaultBranch: initBranch(config.Branch)},
		})
		if err != nil {
			return nil, fmt.Errorf("git init: %w", err)
		}
		_, err = repo.CreateRemote(&gitconfig.RemoteConfig{
			Name: "origin",
			URLs: []string{config.RepoUrl},
		})
		if err != nil {
			return nil, fmt.Errorf("add remote: %w", err)
		}
	} else {
		slog.Info("[PUSH] Cloned remote successfully")
		if head, headErr := repo.Head(); headErr == nil {
			clonedTip = head.Hash()
			hasClonedTip = true
		}
		remoteEntries, err = collectRepoEntries(repoDir)
		if err != nil {
			return nil, fmt.Errorf("read remote entries: %w", err)
		}
		entries, err := os.ReadDir(repoDir)
		if err != nil {
			return nil, fmt.Errorf("read dir: %w", err)
		}
		for _, entry := range entries {
			if entry.Name() == ".git" {
				continue
			}
			if err := os.RemoveAll(filepath.Join(repoDir, entry.Name())); err != nil {
				return nil, fmt.Errorf("remove file %s: %w", entry.Name(), err)
			}
		}
	}

	remoteTip := ""
	if hasClonedTip {
		remoteTip = clonedTip.String()
	}
	remoteHash := hashSyncEntries(remoteEntries)

	if !force {
		if localHash == remoteHash {
			g.updateSyncState(ctx, fingerprint, remoteTip, localHash, localEntries)
			msg := "already up to date"
			g.logSyncSuccess(ctx, fingerprint, "push", msg, 0)
			return &PullResult{Status: "success", Operation: "push", EntriesChanged: 0, Message: msg}, nil
		}
		if len(remoteEntries) > 0 {
			if config.LastSyncedCommit == "" {
				return nil, &SyncConflictError{
					Reason:  "remote_has_entries",
					Message: "remote repository already contains entries; pull first or force push",
				}
			}
			if config.LastSyncedCommit != remoteTip {
				if config.LastSyncedEntriesHash != "" && localHash == config.LastSyncedEntriesHash {
					return nil, &SyncConflictError{
						Reason:  "remote_changed",
						Message: "remote has new commits since your last sync; pull first or force push",
					}
				}
				return nil, &SyncConflictError{
					Reason:  "diverged",
					Message: "local and remote both changed since your last sync; pull first or force push",
				}
			}
		}
	}

	count, err := g.exportPasswordStore(ctx, fingerprint, repoDir)
	if err != nil {
		return nil, fmt.Errorf("export entries: %w", err)
	}

	user, err := g.q.GetUser(ctx, fingerprint)
	if err != nil {
		return nil, fmt.Errorf("get user: %w", err)
	}
	gpgID := fingerprint
	if user.GpgID != nil && *user.GpgID != "" {
		gpgID = *user.GpgID
	}
	gpgIDPath := filepath.Join(repoDir, ".gpg-id")
	if err := os.WriteFile(gpgIDPath, []byte(gpgID), 0600); err != nil {
		return nil, fmt.Errorf("write .gpg-id: %w", err)
	}

	w, err := repo.Worktree()
	if err != nil {
		return nil, fmt.Errorf("get worktree: %w", err)
	}
	if err := w.AddWithOptions(&git.AddOptions{All: true}); err != nil {
		return nil, fmt.Errorf("git add: %w", err)
	}

	commitMsg := fmt.Sprintf("Sync: %s", time.Now().Format(time.RFC3339))
	_, err = w.Commit(commitMsg, &git.CommitOptions{
		Author: &object.Signature{
			Name:  "WebPass",
			Email: "webpass@local",
			When:  time.Now(),
		},
	})
	if errors.Is(err, git.ErrEmptyCommit) {
		g.updateSyncState(ctx, fingerprint, remoteTip, localHash, localEntries)
		msg := "already up to date"
		g.logSyncSuccess(ctx, fingerprint, "push", msg, 0)
		return &PullResult{Status: "success", Operation: "push", EntriesChanged: 0, Message: msg}, nil
	}
	if err != nil {
		return nil, fmt.Errorf("git commit: %w", err)
	}

	remote, err := repo.Remote("origin")
	if err != nil {
		return nil, fmt.Errorf("get remote: %w", err)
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
		Force:      true,
	}
	if hasClonedTip {
		// Compare-and-swap: fail instead of overwriting if the remote branch
		// moved after we cloned it (for example, pass git push just ran).
		pushOpts.RequireRemoteRefs = []gitconfig.RefSpec{
			gitconfig.RefSpec(fmt.Sprintf("%s:refs/heads/%s", clonedTip.String(), branchName)),
		}
	}
	pushErr := remote.PushContext(ctx, pushOpts)
	if pushErr != nil {
		if pushErr == git.NoErrAlreadyUpToDate {
			slog.Info("[PUSH] Already up-to-date")
		} else {
			return nil, fmt.Errorf("git push --force: %w", pushErr)
		}
	} else {
		slog.Info("[PUSH] Pushed --force", "branch", branchName)
	}

	g.updateSyncState(ctx, fingerprint, headRef.Hash().String(), localHash, localEntries)
	g.logSyncSuccess(ctx, fingerprint, "push", commitMsg, count)

	return &PullResult{
		Status:         "success",
		Operation:      "push",
		EntriesChanged: count,
		Message:        fmt.Sprintf("synced %d entries", count),
	}, nil
}

// Pull clones remote and imports to local DB (one-way sync).
//
// Without force it refuses to replace local entries that changed since the
// last sync; otherwise the repository replaces the local entry set.
func (g *GitService) Pull(ctx context.Context, fingerprint, token string, force bool) (result *PullResult, err error) {
	defer g.lockRepo(fingerprint)()
	defer func() {
		if err != nil {
			g.logSyncFailure(fingerprint, "pull", token, err)
		}
	}()

	slog.Info("[PULL] Starting git pull", "fingerprint", fingerprint)
	config, auth, repoDir, err := g.prepareSync(ctx, fingerprint, token)
	if err != nil {
		return nil, err
	}
	defer func() {
		if err := g.cleanupRepoDir(fingerprint); err != nil {
			slog.Warn("[PULL] cleanup failed", "fingerprint", fingerprint, "error", err)
		}
	}()

	localEntries, err := g.localSyncEntries(ctx, fingerprint)
	if err != nil {
		return nil, fmt.Errorf("list entries: %w", err)
	}
	localHash := hashSyncEntries(localEntries)

	var repo *git.Repository
	err = runWithRepoLimit(ctx, repoDir, maxRepoBytes(), func(ctx context.Context) error {
		var e error
		repo, e = git.PlainCloneContext(ctx, repoDir, false, shallowCloneOptions(config.RepoUrl, auth, config.Branch))
		return e
	})
	if errors.Is(err, errRepoTooLarge) {
		return nil, err
	}
	if err != nil {
		return nil, fmt.Errorf("git clone: %w", err)
	}

	staged, err := collectRepoEntries(repoDir)
	if err != nil {
		return nil, fmt.Errorf("read remote entries: %w", err)
	}
	remoteHash := hashSyncEntries(staged)
	remoteTip := ""
	if head, headErr := repo.Head(); headErr == nil {
		remoteTip = head.Hash().String()
	}

	if localHash == remoteHash {
		g.updateSyncState(ctx, fingerprint, remoteTip, remoteHash, staged)
		msg := "already up to date"
		g.logSyncSuccess(ctx, fingerprint, "pull", msg, 0)
		return &PullResult{Status: "success", Operation: "pull", EntriesChanged: 0, Message: msg}, nil
	}

	if !force {
		localUnsynced := (config.LastSyncedEntriesHash == "" && len(localEntries) > 0) ||
			(config.LastSyncedEntriesHash != "" && localHash != config.LastSyncedEntriesHash)
		if localUnsynced {
			return nil, &SyncConflictError{
				Reason:  "local_changed",
				Message: "local entries changed since your last sync; pull would discard them. Push first or force pull",
			}
		}
	}

	if gpgIDData, err := readRegularFile(filepath.Join(repoDir, ".gpg-id"), 4096); err == nil {
		gpgIDStr := strings.TrimSpace(string(gpgIDData))
		if gpgIDStr == "" || len(gpgIDStr) > 255 || strings.ContainsAny(gpgIDStr, "\r\n\x00") {
			slog.Warn("[PULL] Ignoring invalid .gpg-id", "fingerprint", fingerprint)
		} else if err := g.q.UpdateUserGpgID(ctx, dbgen.UpdateUserGpgIDParams{
			GpgID:       &gpgIDStr,
			Fingerprint: fingerprint,
		}); err != nil {
			slog.Warn("[PULL] Failed to store .gpg-id", "error", err)
		}
	}

	count, err := g.syncDatabase(ctx, fingerprint, staged)
	if err != nil {
		return nil, fmt.Errorf("sync database: %w", err)
	}

	g.updateSyncState(ctx, fingerprint, remoteTip, remoteHash, staged)
	msg := fmt.Sprintf("synced %d entries from remote", count)
	g.logSyncSuccess(ctx, fingerprint, "pull", msg, count)

	return &PullResult{
		Status:         "success",
		Operation:      "pull",
		EntriesChanged: count,
		Message:        msg,
	}, nil
}

// collectRepoEntries reads and validates every .gpg file in a checked-out
// repository. Non-regular files (symlinks, devices) are ignored so a hostile
// repository cannot make the server read local files.
func collectRepoEntries(repoDir string) ([]syncEntry, error) {
	var staged []syncEntry
	var totalBytes int64

	err := filepath.Walk(repoDir, func(path string, info os.FileInfo, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if info.IsDir() {
			if info.Name() == ".git" {
				return filepath.SkipDir
			}
			return nil
		}
		// Never read symlinks or other special files: a malicious repository
		// could otherwise ship "x.gpg -> /etc/shadow" (or the SQLite DB) and
		// have the server copy arbitrary local files into the user's entries.
		if !info.Mode().IsRegular() {
			slog.Warn("[GIT] Skipping non-regular file", "path", path)
			return nil
		}
		if info.Size() > maxEntrySize {
			slog.Warn("[GIT] Skipping oversized entry", "path", path, "size", info.Size())
			return nil
		}
		if !strings.HasSuffix(path, ".gpg") {
			return nil
		}
		relPath, err := filepath.Rel(repoDir, path)
		if err != nil {
			return err
		}
		entryPath := strings.TrimSuffix(relPath, ".gpg")
		entryPath = filepath.ToSlash(entryPath)
		cleanPath, err := validateEntryPath(entryPath)
		if err != nil {
			slog.Warn("[GIT] Skipping entry with invalid path", "path", entryPath, "error", err)
			return nil
		}
		if len(staged) >= maxImportEntries {
			return fmt.Errorf("repository has too many entries (limit %d)", maxImportEntries)
		}
		content, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		totalBytes += int64(len(content))
		if totalBytes > maxImportTotalBytes {
			return fmt.Errorf("repository exceeds the maximum import size")
		}
		staged = append(staged, syncEntry{path: cleanPath, content: content})
		return nil
	})
	if err != nil {
		return nil, err
	}
	return staged, nil
}

// syncDatabase imports the repository entries into the DB inside a single
// transaction. Existing local entries are replaced only if every validation
// passed; an unexpectedly empty repository never deletes local data.
func (g *GitService) syncDatabase(ctx context.Context, fingerprint string, staged []syncEntry) (int, error) {
	tx, err := g.db.BeginTx(ctx, nil)
	if err != nil {
		return 0, fmt.Errorf("begin transaction: %w", err)
	}
	defer func() { _ = tx.Rollback() }()
	qtx := g.q.WithTx(tx)

	existing, err := qtx.ListEntries(ctx, fingerprint)
	if err != nil {
		return 0, fmt.Errorf("list entries: %w", err)
	}
	if len(staged) == 0 && len(existing) > 0 {
		return 0, fmt.Errorf("remote repository contains no entries; refusing to delete local entries")
	}

	for _, entry := range existing {
		if err := qtx.DeleteEntry(ctx, dbgen.DeleteEntryParams{
			Fingerprint: fingerprint,
			Path:        entry.Path,
		}); err != nil {
			return 0, fmt.Errorf("delete entry %s: %w", entry.Path, err)
		}
	}
	for _, entry := range staged {
		if err := qtx.UpsertEntry(ctx, dbgen.UpsertEntryParams{
			Fingerprint: fingerprint,
			Path:        entry.path,
			Content:     entry.content,
		}); err != nil {
			return 0, fmt.Errorf("upsert entry %s: %w", entry.path, err)
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, fmt.Errorf("commit import: %w", err)
	}
	return len(staged), nil
}

// exportPasswordStore exports all DB entries to .gpg files
func (g *GitService) exportPasswordStore(ctx context.Context, fingerprint, repoDir string) (int, error) {
	entries, err := g.q.ListEntriesContent(ctx, fingerprint)
	if err != nil {
		return 0, fmt.Errorf("list entries: %w", err)
	}

	count := 0
	for _, entry := range entries {
		// Defense in depth: rows created by older versions (or a future bug)
		// may contain unsafe paths. Never write outside the repo directory.
		cleanPath, err := validateEntryPath(entry.Path)
		if err != nil {
			slog.Warn("[PUSH] Skipping entry with unsafe path", "fingerprint", fingerprint, "path", entry.Path, "error", err)
			continue
		}
		entryPath := filepath.Join(repoDir, cleanPath+".gpg")
		entryDir := filepath.Dir(entryPath)
		if err := os.MkdirAll(entryDir, 0700); err != nil {
			return 0, fmt.Errorf("create dir: %w", err)
		}
		if err := os.WriteFile(entryPath, entry.Content, 0600); err != nil {
			return 0, fmt.Errorf("write entry %s: %w", entry.Path, err)
		}
		count++
	}
	return count, nil
}

func (g *GitService) repoDir(fingerprint string) (string, error) {
	if err := validateRepoFingerprint(fingerprint); err != nil {
		return "", fmt.Errorf("invalid fingerprint for repo path: %w", err)
	}
	dir := filepath.Join(g.repoRoot, fingerprint)

	// Defense in depth: ensure the resolved path stays directly under repoRoot
	// even if validation rules change in the future.
	rel, err := filepath.Rel(g.repoRoot, dir)
	if err != nil || rel == "." || rel == ".." ||
		strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return "", fmt.Errorf("invalid fingerprint for repo path")
	}
	return dir, nil
}
