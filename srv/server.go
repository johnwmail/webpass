package srv

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/go-webauthn/webauthn/webauthn"
	"github.com/golang-jwt/jwt/v5"
	"github.com/pquerna/otp/totp"
	"golang.org/x/crypto/bcrypt"

	"github.com/johnwmail/webpass/db"
	"github.com/johnwmail/webpass/db/dbgen"
)

// Server is the WebPass API server.
type Server struct {
	DB             *sql.DB
	Q              *dbgen.Queries
	JWTKey         []byte
	StaticDir      string // path to an on-disk frontend dist/ directory (optional)
	StaticFS       fs.FS  // embedded frontend filesystem (optional; preferred over StaticDir)
	GitService     *GitService
	Registration   *RegistrationService
	RateLimiter    *RateLimiter      // rate limiter for auth endpoints
	gitLimiter     *RateLimiter      // per-account budget for git push/pull
	policyLimiter  *RateLimiter      // per-account budget for policy updates
	KeyTransfers   *keyTransferStore // temporary in-memory PGP key transfers
	bgStop         chan struct{}     // closed on shutdown to stop background loops
	bgOnce         sync.Once
	hardLimit      time.Duration // hard limit (max session time)
	softLimit      time.Duration // soft limit (browser closed detection)
	frontendOrigin string        // optional exact frontend origin for split deployments
	bcryptCost     int           // bcrypt cost factor for password hashing
	maxBodyBytes   int64         // maximum accepted request body size in bytes
	// PGPKeyTimeoutSeconds is the frontend PGP key auto-lock timeout.
	PGPKeyTimeoutSeconds int
	Secrets              *SecretBox         // encrypts secrets stored at rest (TOTP)
	WebAuthn             *webauthn.WebAuthn // passkey relying party (nil when disabled)
	dummyHash            []byte             // bcrypt hash used for timing-equalised login failures
	// Version info (set from main package)
	Version   string
	BuildTime string
	Commit    string
}

// CloseDB closes the database connection for graceful shutdown.
func (s *Server) CloseDB() error {
	s.bgOnce.Do(func() {
		if s.bgStop != nil {
			close(s.bgStop)
		}
		if s.gitLimiter != nil {
			s.gitLimiter.Stop()
		}
		if s.policyLimiter != nil {
			s.policyLimiter.Stop()
		}
	})
	if s.KeyTransfers != nil {
		s.KeyTransfers.Close()
	}
	if s.DB != nil {
		return s.DB.Close()
	}
	return nil
}

// New creates a new Server, opening the database and running migrations.
func New(dbPath string, jwtKey []byte, hardLimitMin int, softLimitMin int) (*Server, error) {
	wdb, err := db.Open(dbPath)
	if err != nil {
		return nil, fmt.Errorf("open db: %w", err)
	}
	if err := db.RunMigrations(wdb); err != nil {
		return nil, fmt.Errorf("run migrations: %w", err)
	}

	frontendOrigin, err := parseFrontendOrigin(os.Getenv("FRONTEND_ORIGIN"))
	if err != nil {
		_ = wdb.Close()
		return nil, err
	}

	// Bcrypt cost factor for password hashing (default: 12, range: 10-15)
	bcryptCost := 12
	bcryptCostEnv := strings.TrimSpace(os.Getenv("BCRYPT_COST"))
	if bcryptCostEnv != "" {
		if val, err := strconv.Atoi(bcryptCostEnv); err == nil && val >= 10 && val <= 15 {
			bcryptCost = val
		} else {
			slog.Warn("Invalid BCRYPT_COST value, using default 12", "value", bcryptCostEnv)
		}
	}

	// Maximum request body size (default: 8 MiB, range: 1 MiB - 64 MiB)
	const (
		defaultMaxBodyBytes = int64(8 << 20)
		minMaxBodyBytes     = int64(1 << 20)
		maxMaxBodyBytes     = int64(64 << 20)
	)
	maxBodyBytes := defaultMaxBodyBytes
	if raw := strings.TrimSpace(os.Getenv("MAX_REQUEST_BODY_BYTES")); raw != "" {
		if val, err := strconv.ParseInt(raw, 10, 64); err == nil && val >= minMaxBodyBytes && val <= maxMaxBodyBytes {
			maxBodyBytes = val
		} else {
			slog.Warn("Invalid MAX_REQUEST_BODY_BYTES value, using default 8 MiB", "value", raw)
		}
	}

	// Frontend PGP key auto-lock timeout (seconds).
	const defaultPGPKeyTimeout = 30
	pgpKeyTimeout := defaultPGPKeyTimeout
	if raw := strings.TrimSpace(os.Getenv("PGP_KEY_TIMEOUT_SECONDS")); raw != "" {
		if val, err := strconv.Atoi(raw); err == nil && (val == 0 || (val >= 5 && val <= 3600)) {
			pgpKeyTimeout = val
		} else {
			slog.Warn("Invalid PGP_KEY_TIMEOUT_SECONDS value, using default 30", "value", raw)
		}
	}

	s := &Server{
		DB:                   wdb,
		Q:                    dbgen.New(wdb),
		JWTKey:               jwtKey,
		frontendOrigin:       frontendOrigin,
		bcryptCost:           bcryptCost,
		maxBodyBytes:         maxBodyBytes,
		PGPKeyTimeoutSeconds: pgpKeyTimeout,
	}

	secrets, err := loadSecretBox(dbPath, jwtKey)
	if err != nil {
		_ = wdb.Close()
		return nil, fmt.Errorf("load data encryption key: %w", err)
	}
	s.Secrets = secrets

	// Precompute a hash so logins for unknown users still perform a bcrypt
	// comparison, preventing timing-based account enumeration.
	dummyHash, err := bcrypt.GenerateFromPassword([]byte("webpass-dummy-password"), bcryptCost)
	if err != nil {
		_ = wdb.Close()
		return nil, fmt.Errorf("generate dummy password hash: %w", err)
	}
	s.dummyHash = dummyHash

	wa, err := newWebAuthn()
	if err != nil {
		_ = wdb.Close()
		return nil, err
	}
	s.WebAuthn = wa
	s.hardLimit = time.Duration(hardLimitMin) * time.Minute
	s.softLimit = time.Duration(softLimitMin) * time.Minute

	// Initialize Git service
	repoRoot := os.Getenv("GIT_REPO_ROOT")
	if repoRoot == "" {
		repoRoot = "/data/git-repos"
	}
	if err := os.MkdirAll(repoRoot, 0700); err != nil {
		return nil, fmt.Errorf("create repo root: %w", err)
	}
	s.GitService = NewGitService(dbPath, wdb, s.Q, repoRoot)

	// Initialize Registration service
	s.Registration = NewRegistrationService()

	// Initialize Rate Limiter
	s.RateLimiter = NewRateLimiter()
	s.gitLimiter = newRateLimiter(gitSyncRateLimit(), gitSyncRateWindow)
	s.policyLimiter = newRateLimiter(policyRateLimit(), policyRateWindow)

	// Temporary key transfers live in memory only (never written to disk).
	s.KeyTransfers = NewKeyTransferStore()

	s.bgStop = make(chan struct{})
	go s.auditPruneLoop(s.bgStop)

	return s, nil
}

// Handler returns the root http.Handler with CORS and routing.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()

	// Public routes (no rate limiting)
	mux.HandleFunc("GET /api/{fingerprint}", s.handleGetUser)

	// Rate-limited routes (authentication endpoints)
	mux.HandleFunc("POST /api", s.rateLimitMiddleware(s.handleCreateUser))
	mux.HandleFunc("POST /api/login", s.rateLimitMiddleware(s.handleLoginByIdentifier))
	mux.HandleFunc("POST /api/{fingerprint}/login", s.rateLimitMiddleware(s.handleLogin))
	mux.HandleFunc("POST /api/{fingerprint}/login/2fa", s.rateLimitMiddleware(s.handleLogin2FA))
	mux.HandleFunc("POST /api/{fingerprint}/login/webauthn/begin", s.rateLimitMiddleware(s.handleLoginWebAuthnBegin))
	mux.HandleFunc("POST /api/{fingerprint}/login/webauthn/finish", s.rateLimitMiddleware(s.handleLoginWebAuthnFinish))
	mux.HandleFunc("POST /api/{fingerprint}/login/recovery", s.rateLimitMiddleware(s.handleLoginRecovery))
	mux.HandleFunc("POST /api/logout", s.handleLogout)

	// Authenticated routes. Endpoints that re-check the current password are
	// additionally limited (failures only) so a stolen session cannot guess it.
	mux.HandleFunc("GET /api/session", s.handleSession)
	mux.HandleFunc("GET /api/{fingerprint}/key", s.requireAuth(s.handleGetKey))
	mux.HandleFunc("PUT /api/{fingerprint}/key", s.requireAuth(s.handlePutKey))
	mux.HandleFunc("PUT /api/{fingerprint}/dek", s.requireAuth(s.handlePutDek))
	mux.HandleFunc("PUT /api/{fingerprint}/settings", s.requireAuth(s.handlePutSettings))
	mux.HandleFunc("POST /api/{fingerprint}/totp/setup", s.requireAuth(s.reauthRateLimit(s.handleTOTPSetup)))
	mux.HandleFunc("POST /api/{fingerprint}/totp/confirm", s.requireAuth(s.reauthRateLimit(s.handleTOTPConfirm)))
	mux.HandleFunc("GET /api/{fingerprint}/totp/status", s.requireAuth(s.handleTOTPStatus))
	mux.HandleFunc("POST /api/{fingerprint}/totp/disable", s.requireAuth(s.reauthRateLimit(s.handleTOTPDisable)))
	mux.HandleFunc("POST /api/{fingerprint}/webauthn/register/begin", s.requireAuth(s.reauthRateLimit(s.handleWebAuthnRegisterBegin)))
	mux.HandleFunc("POST /api/{fingerprint}/webauthn/register/finish", s.requireAuth(s.handleWebAuthnRegisterFinish))
	mux.HandleFunc("GET /api/{fingerprint}/webauthn/credentials", s.requireAuth(s.handleListWebAuthnCredentials))
	mux.HandleFunc("DELETE /api/{fingerprint}/webauthn/credentials/{id}", s.requireAuth(s.reauthRateLimit(s.handleDeleteWebAuthnCredential)))
	// Step-up passkey assertion used before sensitive MFA changes.
	mux.HandleFunc("POST /api/{fingerprint}/webauthn/reauth/begin", s.requireAuth(s.reauthRateLimit(s.handleWebAuthnReauthBegin)))
	mux.HandleFunc("POST /api/{fingerprint}/webauthn/reauth/finish", s.requireAuth(s.reauthRateLimit(s.handleWebAuthnReauthFinish)))
	// Temporary, client-encrypted key transfer between devices. Authenticate
	// first so unauthenticated requests cannot exhaust a victim's budget.
	mux.HandleFunc("POST /api/{fingerprint}/key-transfer", s.requireAuth(s.rateLimitMiddleware(s.handleCreateKeyTransfer)))
	mux.HandleFunc("POST /api/{fingerprint}/key-transfer/envelope", s.requireAuth(s.rateLimitMiddleware(s.handleFetchKeyTransferEnvelope)))
	mux.HandleFunc("POST /api/{fingerprint}/key-transfer/request", s.requireAuth(s.rateLimitMiddleware(s.handleRequestKeyTransfer)))
	mux.HandleFunc("POST /api/{fingerprint}/key-transfer/approve", s.requireAuth(s.rateLimitMiddleware(s.handleApproveKeyTransfer)))
	mux.HandleFunc("POST /api/{fingerprint}/key-transfer/deny", s.requireAuth(s.rateLimitMiddleware(s.handleDenyKeyTransfer)))
	mux.HandleFunc("POST /api/{fingerprint}/key-transfer/redeem", s.requireAuth(s.rateLimitMiddleware(s.handleRedeemKeyTransfer)))
	mux.HandleFunc("DELETE /api/{fingerprint}/key-transfer", s.requireAuth(s.handleRevokeKeyTransfer))
	mux.HandleFunc("GET /api/{fingerprint}/key-transfer/status", s.requireAuth(s.handleKeyTransferStatus))
	mux.HandleFunc("GET /api/{fingerprint}/policy", s.requireAuth(s.handleGetPolicy))
	mux.HandleFunc("PUT /api/{fingerprint}/policy", s.requireAuth(s.policyLimit(s.handlePutPolicy)))
	mux.HandleFunc("GET /api/{fingerprint}/entries", s.requireAuth(s.handleListEntries))
	mux.HandleFunc("POST /api/{fingerprint}/entries/move", s.requireAuth(s.handleMoveEntry))
	mux.HandleFunc("GET /api/{fingerprint}/export", s.requireAuth(s.handleExport))
	mux.HandleFunc("POST /api/{fingerprint}/import", s.requireAuth(s.handleImport))
	// Git sync routes
	mux.HandleFunc("GET /api/{fingerprint}/git/status", s.requireAuth(s.handleGitStatus))
	mux.HandleFunc("GET /api/{fingerprint}/git/config", s.requireAuth(s.handleGitGetConfig))
	mux.HandleFunc("POST /api/{fingerprint}/git/config", s.requireAuth(s.handleGitConfig))
	mux.HandleFunc("POST /api/{fingerprint}/git/push", s.requireAuth(s.gitSyncLimit(s.handleGitPush)))
	mux.HandleFunc("POST /api/{fingerprint}/git/pull", s.requireAuth(s.gitSyncLimit(s.handleGitPull)))
	mux.HandleFunc("POST /api/{fingerprint}/git/merge", s.requireAuth(s.gitSyncLimit(s.handleGitMerge)))
	mux.HandleFunc("GET /api/{fingerprint}/git/log", s.requireAuth(s.handleGitLog))
	// SSH known hosts routes
	mux.HandleFunc("POST /api/{fingerprint}/git/trust-hostkey", s.requireAuth(s.handleTrustHostKey))
	mux.HandleFunc("GET /api/{fingerprint}/git/trusted-hosts", s.requireAuth(s.handleListTrustedHosts))
	mux.HandleFunc("DELETE /api/{fingerprint}/git/trusted-hosts/{host}", s.requireAuth(s.handleDeleteTrustedHost))
	// Wildcard entry routes — {path...} captures the rest
	mux.HandleFunc("GET /api/{fingerprint}/entries/{path...}", s.requireAuth(s.handleGetEntry))
	mux.HandleFunc("PUT /api/{fingerprint}/entries/{path...}", s.requireAuth(s.handlePutEntry))
	mux.HandleFunc("DELETE /api/{fingerprint}/entries/{path...}", s.requireAuth(s.handleDeleteEntry))

	// Account deletion
	mux.HandleFunc("DELETE /api/{fingerprint}/account", s.requireAuth(s.reauthRateLimit(s.handleDeleteAccount)))

	// Password change
	mux.HandleFunc("POST /api/{fingerprint}/password", s.requireAuth(s.reauthRateLimit(s.handleChangePassword)))

	// Revoke all sessions (password/2FA changes also do this automatically)
	mux.HandleFunc("POST /api/{fingerprint}/sessions/revoke", s.requireAuth(s.handleRevokeSessions))

	// Security audit log
	mux.HandleFunc("GET /api/{fingerprint}/audit", s.requireAuth(s.handleAuditLog))

	// Health check
	mux.HandleFunc("GET /api/health", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	})

	// Version info
	mux.HandleFunc("GET /api/version", s.handleVersion)

	// Unknown API paths must not fall through to the frontend. These are less
	// specific than the routes above, so registered endpoints still win.
	mux.HandleFunc("/api/", func(w http.ResponseWriter, r *http.Request) {
		jsonError(w, "not found", http.StatusNotFound)
	})
	mux.HandleFunc("/api", func(w http.ResponseWriter, r *http.Request) {
		jsonError(w, "not found", http.StatusNotFound)
	})

	// Serve frontend files if an embedded or on-disk filesystem is configured.
	// StaticFS (embedded assets) is used when set; otherwise StaticDir (an
	// on-disk override for local development and E2E tests) is used.
	// The UI is one page at / and uses hash routes (for example /#/transfer),
	// so missing paths are 404 rather than index.html.
	staticFS := s.StaticFS
	if staticFS == nil && s.StaticDir != "" {
		staticFS = os.DirFS(s.StaticDir)
	}
	if staticFS != nil {
		fileServer := http.FileServerFS(staticFS)
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			if r.Method != http.MethodGet && r.Method != http.MethodHead {
				http.NotFound(w, r)
				return
			}
			cleaned := path.Clean("/" + r.URL.Path)
			// Reject non-canonical paths (trailing slash, dot segments) and
			// directories so the file server cannot list them.
			if r.URL.Path != cleaned {
				http.NotFound(w, r)
				return
			}
			if cleaned == "/" || cleaned == "/index.html" {
				s.serveIndexHTML(w, r, staticFS)
				return
			}
			name := strings.TrimPrefix(cleaned, "/")
			if !fs.ValidPath(name) {
				http.NotFound(w, r)
				return
			}
			// Deployment metadata that lives in dist/ but is not part of the app.
			if name == "_headers" || name == ".gitkeep" {
				http.NotFound(w, r)
				return
			}
			info, err := fs.Stat(staticFS, name)
			if err != nil || info.IsDir() {
				http.NotFound(w, r)
				return
			}
			fileServer.ServeHTTP(w, r)
		})
	}

	// Apply middleware chain: Security Headers -> CSRF -> Router
	handler := http.Handler(mux)
	handler = s.csrfMiddleware(handler)
	handler = s.bodyLimitMiddleware(handler)
	if s.frontendOrigin != "" {
		handler = s.corsMiddleware(handler)
	}
	handler = securityHeadersMiddleware(handler)
	handler = s.httpsRedirectMiddleware(handler)
	return handler
}

// Build metadata tags written by frontend/index.html. The SPA falls back to
// these values when its bundle was compiled without FRONTEND_VERSION (for
// example a plain `npm run build`), which previously made a release report
// "vdev" in the UI even though the server knew its real version.
var (
	buildVersionMetaPattern  = regexp.MustCompile(`(<meta name="build-version" content=")[^"]*(")`)
	buildCommitMetaPattern   = regexp.MustCompile(`(<meta name="build-commit" content=")[^"]*(")`)
	buildTimeMetaPattern     = regexp.MustCompile(`(<meta name="build-time" content=")[^"]*(")`)
	pgpKeyTimeoutMetaPattern = regexp.MustCompile(`(<meta name="pgp-key-timeout-seconds" content=")[^"]*(")`)
	sessionIdleMetaPattern   = regexp.MustCompile(`(<meta name="session-idle-seconds" content=")[^"]*(")`)
)

// injectBuildMeta replaces the build metadata meta tags in index.html.
func injectBuildMeta(data []byte, version, commit, buildTime string) []byte {
	page := string(data)
	replace := func(re *regexp.Regexp, value string) {
		if value == "" {
			return
		}
		page = re.ReplaceAllString(page, "${1}"+html.EscapeString(value)+"${2}")
	}
	replace(buildVersionMetaPattern, version)
	replace(buildCommitMetaPattern, commit)
	replace(buildTimeMetaPattern, buildTime)
	return []byte(page)
}

// injectPGPKeyTimeout replaces the frontend PGP key auto-lock timeout meta tag.
func injectPGPKeyTimeout(data []byte, seconds int) []byte {
	if seconds < 0 {
		return data
	}
	page := pgpKeyTimeoutMetaPattern.ReplaceAllString(string(data), "${1}"+strconv.Itoa(seconds)+"${2}")
	return []byte(page)
}

// injectSessionIdle replaces the session idle-limit meta tag so the UI can show
// how long the session may stay inactive (SESSION_SOFTLIMIT_MINUTES).
func injectSessionIdle(data []byte, seconds int) []byte {
	if seconds <= 0 {
		return data
	}
	page := sessionIdleMetaPattern.ReplaceAllString(string(data), "${1}"+strconv.Itoa(seconds)+"${2}")
	return []byte(page)
}

// serveIndexHTML serves index.html with the server's build metadata injected.
func (s *Server) serveIndexHTML(w http.ResponseWriter, r *http.Request, staticFS fs.FS) {
	data, err := fs.ReadFile(staticFS, "index.html")
	if err != nil {
		http.NotFound(w, r)
		return
	}
	var modTime time.Time
	if info, statErr := fs.Stat(staticFS, "index.html"); statErr == nil {
		modTime = info.ModTime()
	}
	data = injectBuildMeta(data, s.Version, s.Commit, s.BuildTime)
	data = injectPGPKeyTimeout(data, s.PGPKeyTimeoutSeconds)
	data = injectSessionIdle(data, int(s.softLimit/time.Second))
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	http.ServeContent(w, r, "index.html", modTime, bytes.NewReader(data))
}

// ---------------------------------------------------------------------------
// HTTPS enforcement
// ---------------------------------------------------------------------------

// httpsRedirectMiddleware enforces HTTPS when REQUIRE_HTTPS=true. API requests
// receive a 403 (no redirect body), while browser navigation is redirected.
func (s *Server) httpsRedirectMiddleware(next http.Handler) http.Handler {
	if !envBool("REQUIRE_HTTPS") {
		return next
	}
	if strings.TrimSpace(os.Getenv("TRUSTED_PROXIES")) == "" {
		slog.Warn("REQUIRE_HTTPS is set but TRUSTED_PROXIES is empty: X-Forwarded-Proto is ignored, " +
			"so every non-localhost request that is not terminated by this process is rejected. " +
			"Behind a reverse proxy, set TRUSTED_PROXIES to the proxy address.")
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !isValidHostHeader(r.Host) {
			http.Error(w, "invalid host", http.StatusBadRequest)
			return
		}
		if isHTTPSRequest(r) || isLocalRequestHost(r.Host) {
			next.ServeHTTP(w, r)
			return
		}
		if r.URL.Path == "/api" || strings.HasPrefix(r.URL.Path, "/api/") {
			jsonError(w, "https required", http.StatusForbidden)
			return
		}
		http.Redirect(w, r, "https://"+r.Host+r.URL.RequestURI(), http.StatusPermanentRedirect)
	})
}

// isValidHostHeader rejects Host values that could break out of the redirect
// URL (userinfo, path, query, fragment, whitespace or control characters).
func isValidHostHeader(host string) bool {
	if host == "" || len(host) > 255 {
		return false
	}
	for _, r := range host {
		if r <= 0x20 || r >= 0x7f || strings.ContainsRune(`/\@?#"'<>%`, r) {
			return false
		}
	}
	u, err := url.Parse("https://" + host)
	if err != nil || u.Host != host || u.User != nil || u.Path != "" || u.RawQuery != "" || u.Fragment != "" {
		return false
	}
	if u.Hostname() == "" {
		return false
	}
	if port := u.Port(); port != "" {
		n, err := strconv.Atoi(port)
		if err != nil || n < 1 || n > 65535 {
			return false
		}
	}
	return true
}

func isLocalRequestHost(hostport string) bool {
	host := hostport
	if h, _, err := net.SplitHostPort(hostport); err == nil {
		host = h
	}
	host = strings.Trim(host, "[]")
	return host == "localhost" || host == "127.0.0.1" || host == "::1"
}

// ---------------------------------------------------------------------------
// Split frontend (single exact origin)
// ---------------------------------------------------------------------------

// parseFrontendOrigin validates the optional FRONTEND_ORIGIN setting. It must
// be an exact origin (scheme://host[:port]) with no path/query/fragment/userinfo.
// Plain HTTP is accepted only for loopback development origins.
func parseFrontendOrigin(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", nil
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", fmt.Errorf("invalid FRONTEND_ORIGIN: must be an exact origin like https://app.example.com")
	}
	if u.Path != "" && u.Path != "/" {
		return "", fmt.Errorf("invalid FRONTEND_ORIGIN: must not contain a path")
	}
	scheme := strings.ToLower(u.Scheme)
	hostname := u.Hostname()
	loopback := strings.EqualFold(hostname, "localhost")
	if ip := net.ParseIP(hostname); ip != nil && ip.IsLoopback() {
		loopback = true
	}
	if scheme != "https" && (scheme != "http" || !loopback) {
		return "", fmt.Errorf("invalid FRONTEND_ORIGIN: HTTPS is required (HTTP is only allowed for localhost)")
	}
	return scheme + "://" + strings.ToLower(u.Host), nil
}

// corsMiddleware allows only the single configured FRONTEND_ORIGIN with
// credentials. It is only installed when FRONTEND_ORIGIN is set.
func (s *Server) corsMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if origin != "" {
			w.Header().Add("Vary", "Origin")
			if origin == s.frontendOrigin {
				w.Header().Set("Access-Control-Allow-Origin", origin)
				w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
				w.Header().Set("Access-Control-Allow-Headers", "Content-Type, X-CSRF-Token, X-Registration-Code")
				w.Header().Set("Access-Control-Allow-Credentials", "true")
				w.Header().Set("Access-Control-Expose-Headers", "X-CSRF-Token")
				w.Header().Set("Access-Control-Max-Age", "86400")
			}
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

// cookieSameSite returns None when a separate frontend origin is configured
// (cross-origin cookies require SameSite=None), otherwise the strict default.
func (s *Server) cookieSameSite() http.SameSite {
	if s.frontendOrigin != "" {
		return http.SameSiteNoneMode
	}
	return http.SameSiteStrictMode
}

// ---------------------------------------------------------------------------
// Request body size limits
// ---------------------------------------------------------------------------

// bodyLimitMiddleware rejects oversized requests before any handler runs and
// caps chunked/unknown-length bodies with http.MaxBytesReader.
func (s *Server) bodyLimitMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if s.maxBodyBytes > 0 {
			if r.ContentLength > s.maxBodyBytes {
				jsonError(w, "request body too large", http.StatusRequestEntityTooLarge)
				return
			}
			if r.Body != nil {
				r.Body = http.MaxBytesReader(w, r.Body, s.maxBodyBytes)
			}
		}
		next.ServeHTTP(w, r)
	})
}

// ---------------------------------------------------------------------------
// Security Headers
// ---------------------------------------------------------------------------

func securityHeadersMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Prevent MIME type sniffing
		w.Header().Set("X-Content-Type-Options", "nosniff")
		// Prevent clickjacking
		w.Header().Set("X-Frame-Options", "DENY")
		// Control referrer information
		w.Header().Set("Referrer-Policy", "no-referrer")
		// Content Security Policy - restrict resource loading
		// Note: worker-src must include 'self' and blob: for OpenPGP.js web workers
		w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; worker-src 'self' blob:; object-src 'none'; frame-src 'none'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'")
		// Prevent browsers from applying XSS filtering
		w.Header().Set("X-XSS-Protection", "0")
		// Permissions Policy - restrict browser features
		w.Header().Set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), clipboard-write=(self)")
		// Isolate the document from cross-origin windows/resources.
		w.Header().Set("Cross-Origin-Opener-Policy", "same-origin")
		w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
		// Only enable HSTS on requests that actually arrived over HTTPS.
		if isHTTPSRequest(r) {
			w.Header().Set("Strict-Transport-Security", "max-age=31536000")
		}
		// API responses contain tokens and encrypted blobs: never cache them.
		if r.URL.Path == "/api" || strings.HasPrefix(r.URL.Path, "/api/") {
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("Pragma", "no-cache")
		}

		next.ServeHTTP(w, r)
	})
}

// ---------------------------------------------------------------------------
// CSRF Protection
// ---------------------------------------------------------------------------

// csrfTokenHeader is the header the client sends with the CSRF token
const csrfTokenHeader = "X-CSRF-Token"

// csrfTokenCookie is the name of the cookie holding the CSRF token
const csrfTokenCookie = "webpass_csrf"

// Both auth and CSRF cookies are session cookies (no Max-Age/Expires): the
// browser stores nothing persistently for WebPass. Closing the browser drops
// them; a reload within the same browser session restores state from the
// server via GET /api/session.

// generateCSRFToken creates a random CSRF token
func generateCSRFToken() string {
	b := make([]byte, 32)
	if _, err := io.ReadFull(rand.Reader, b); err != nil {
		panic("csrf token generation failed: " + err.Error())
	}
	return base64.StdEncoding.EncodeToString(b)
}

// csrfMiddleware issues a CSRF token via cookie on GET requests and validates it on state-changing requests
func (s *Server) csrfMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Skip CSRF for safe methods (GET, HEAD, OPTIONS)
		if r.Method == http.MethodGet || r.Method == http.MethodHead || r.Method == http.MethodOptions {
			token := ""
			if existing, err := r.Cookie(csrfTokenCookie); err == nil && existing.Value != "" {
				token = existing.Value
			} else {
				token = generateCSRFToken()
				cookie := http.Cookie{
					Name:     csrfTokenCookie,
					Value:    token,
					Path:     "/",
					HttpOnly: false,
					Secure:   true,
					SameSite: s.cookieSameSite(),
				}
				http.SetCookie(w, &cookie)
			}
			// Only the configured split frontend (CORS allowlist) can read this
			// header; it bootstraps the CSRF token without exposing the cookie.
			if s.frontendOrigin != "" {
				w.Header().Set(csrfTokenHeader, token)
			}
			next.ServeHTTP(w, r)
			return
		}

		// Every state-changing request, including login, logout and
		// registration, must present the double-submit token: the browser
		// attaches the session cookie automatically even on cross-site forms.
		// An Authorization header does not bypass this check.

		// For state-changing requests (POST, PUT, DELETE, PATCH), validate CSRF token.
		// Only the custom header is accepted: a cross-site HTML form cannot set it.
		token := r.Header.Get(csrfTokenHeader)
		if token == "" {
			slog.Warn("CSRF validation failed: missing CSRF token",
				"method", r.Method,
				"path", r.URL.Path,
				"remote_addr", r.RemoteAddr,
			)
			jsonError(w, "missing csrf token", http.StatusForbidden)
			return
		}

		cookie, err := r.Cookie(csrfTokenCookie)
		if err != nil {
			slog.Warn("CSRF validation failed: missing CSRF cookie",
				"method", r.Method,
				"path", r.URL.Path,
				"remote_addr", r.RemoteAddr,
			)
			jsonError(w, "missing csrf cookie", http.StatusForbidden)
			return
		}

		if !compareTokenSecure(token, cookie.Value) {
			slog.Warn("CSRF validation failed: invalid CSRF token",
				"method", r.Method,
				"path", r.URL.Path,
				"remote_addr", r.RemoteAddr,
			)
			jsonError(w, "invalid csrf token", http.StatusForbidden)
			return
		}

		next.ServeHTTP(w, r)
	})
}

// compareTokenSecure performs constant-time comparison to prevent timing attacks
func compareTokenSecure(a, b string) bool {
	if len(a) != len(b) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

// ---------------------------------------------------------------------------
// JWT helpers
// ---------------------------------------------------------------------------

const (
	tokenIssuer   = "webpass"
	tokenAudience = "webpass"
)

func (s *Server) createToken(fingerprint string, sessionVersion int64) (string, error) {
	now := time.Now()
	jti := make([]byte, 16)
	if _, err := rand.Read(jti); err != nil {
		return "", fmt.Errorf("generate jti: %w", err)
	}
	claims := jwt.MapClaims{
		"fp":  fingerprint,
		"sv":  sessionVersion,
		"iss": tokenIssuer,
		"aud": tokenAudience,
		"iat": now.Unix(),
		"nbf": now.Unix(),
		"exp": now.Add(s.hardLimit).Unix(),
		"jti": hex.EncodeToString(jti),
	}
	token := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	return token.SignedString(s.JWTKey)
}

// requireAuth wraps a handler, verifying JWT and that the token fingerprint
// matches the {fp} path variable.
func (s *Server) requireAuth(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		fp := r.PathValue("fingerprint")
		tokenFP, tokenSV, err := s.verifyToken(r)
		if err != nil {
			jsonError(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if tokenFP != fp {
			jsonError(w, "forbidden", http.StatusForbidden)
			return
		}

		// Check session limits (hard limit, soft limit, and revocation)
		if err := s.checkSessionLimits(r.Context(), fp, tokenSV); err != nil {
			slog.Warn("session limit check failed", "fingerprint", fp, "error", err)
			jsonError(w, err.Error(), http.StatusUnauthorized)
			return
		}

		// Update last activity timestamp
		if err := s.Q.UpdateLastActivity(r.Context(), fp); err != nil {
			slog.Error("update last activity", "error", err)
		}

		next(w, r)
	}
}

// rateLimitMiddleware wraps a handler, checking rate limits before processing.
// It enforces both a per-fingerprint and a per-IP budget: the fingerprint limit
// slows distributed password guessing against one account, while the IP limit
// protects registration and prevents a single source from spraying many users.
func (s *Server) rateLimitMiddleware(next http.HandlerFunc) http.HandlerFunc {
	return s.rateLimitWithScope("", next)
}

// reauthScope budgets failed current-password checks on authenticated
// endpoints, so a stolen session cannot be used to guess the login password.
const reauthScope = "reauth"

// reauthRateLimit limits authenticated endpoints that re-verify the current
// password. Successful checks are refunded, so only failures are counted.
// Wrap it inside requireAuth so unauthenticated requests cannot drain it.
func (s *Server) reauthRateLimit(next http.HandlerFunc) http.HandlerFunc {
	return s.rateLimitWithScope(reauthScope, next)
}

func (s *Server) rateLimitWithScope(fixedScope string, next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		fp := r.PathValue("fingerprint")
		// Reject malformed fingerprints before they become limiter keys, so
		// arbitrary (up to 1 MiB) path segments cannot grow the limiter map.
		if fp != "" && validateFingerprint(fp) != nil {
			jsonError(w, "invalid fingerprint", http.StatusBadRequest)
			return
		}
		scope := fixedScope
		if scope == "" {
			scope = rateLimitScope(r.URL.Path)
		}

		// Check the IP budget first: a source that is already blocked must
		// not be able to create per-fingerprint entries.
		ipKey := scope + ":ip:" + rateLimitIPKey(getClientIP(r))
		if !s.RateLimiter.Allow(ipKey) {
			// Rate limiter already logs the rejection with details
			http.Error(w, "too many attempts, please try again later", http.StatusTooManyRequests)
			return
		}
		var fpKey string
		if fp != "" {
			fpKey = scope + ":fp:" + fp
			if !s.RateLimiter.Allow(fpKey) {
				s.RateLimiter.Release(ipKey)
				http.Error(w, "too many attempts, please try again later", http.StatusTooManyRequests)
				return
			}
		}

		rec := &statusRecorder{ResponseWriter: w}
		next(rec, r)

		status := rec.status
		if status == 0 {
			status = http.StatusOK
		}
		if status < 200 || status >= 300 {
			return
		}
		switch {
		case fixedScope == reauthScope:
			if fpKey != "" {
				s.RateLimiter.Release(fpKey)
			}
			s.RateLimiter.Release(ipKey)
		case strings.HasSuffix(r.URL.Path, "/login/webauthn/finish"):
			// A completed passkey login proves both the password (begin) and
			// the assertion (finish). Refund both requests: each login
			// previously left one attempt on the per-IP budget, so a handful
			// of logins from one address returned 429. Failures (a begin
			// without a finish, or a rejected assertion) are still counted.
			if fpKey != "" {
				s.RateLimiter.Reset(fpKey)
			}
			s.RateLimiter.Release(ipKey) // this finish
			s.RateLimiter.Release(ipKey) // its paired begin
		case isLoginCompletion(r.URL.Path):
			// A completed login clears the per-account failure budget. The
			// per-IP budget is only refunded for this request: clearing it on
			// success would let an attacker with one valid account spray
			// others from the same address.
			if fpKey != "" {
				s.RateLimiter.Reset(fpKey)
			}
			s.RateLimiter.Release(ipKey)
		}
	}
}

const (
	defaultGitSyncRateLimit = 20
	gitSyncRateWindow       = 10 * time.Minute
)

// gitSyncRateLimit reads GIT_SYNC_RATE_LIMIT (1-1000, default 20): the number
// of push/pull operations one account may start per 10 minutes.
func gitSyncRateLimit() int {
	raw := strings.TrimSpace(os.Getenv("GIT_SYNC_RATE_LIMIT"))
	if raw == "" {
		return defaultGitSyncRateLimit
	}
	if v, err := strconv.Atoi(raw); err == nil && v >= 1 && v <= 1000 {
		return v
	}
	slog.Warn("invalid GIT_SYNC_RATE_LIMIT, using default", "value", raw, "default", defaultGitSyncRateLimit)
	return defaultGitSyncRateLimit
}

// gitSyncLimit bounds push/pull per account. Each operation clones a remote
// repository and holds network, disk and CPU, so even an authenticated user
// must not be able to start them in a tight loop. Every request counts,
// successful or not. Wrap it inside requireAuth.
func (s *Server) gitSyncLimit(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.gitLimiter.Allow("git:" + r.PathValue("fingerprint")) {
			http.Error(w, "too many sync requests, please try again later", http.StatusTooManyRequests)
			return
		}
		next(w, r)
	}
}

// rateLimitIPKey groups IPv6 clients by /64, the usual allocation for a
// single host or site; per-address IPv6 limits are trivially bypassed.
func rateLimitIPKey(ip string) string {
	parsed := net.ParseIP(ip)
	if parsed == nil || parsed.To4() != nil {
		return ip
	}
	return parsed.Mask(net.CIDRMask(64, 128)).String() + "/64"
}

// statusRecorder captures the response status code so the rate limiter can
// distinguish successful logins from failures.
type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (w *statusRecorder) WriteHeader(code int) {
	if w.status == 0 {
		w.status = code
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusRecorder) Write(b []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return w.ResponseWriter.Write(b)
}

// isLoginCompletion reports whether a 2xx response on this path means a login
// was actually completed. A WebAuthn begin response is not an authentication,
// and registration responses must not clear any budget.
func isLoginCompletion(path string) bool {
	switch {
	case strings.HasSuffix(path, "/login/webauthn/begin"):
		return false
	case strings.HasSuffix(path, "/login/webauthn/finish"),
		strings.HasSuffix(path, "/login/2fa"),
		strings.HasSuffix(path, "/login/recovery"),
		strings.HasSuffix(path, "/login"):
		return true
	default:
		return false
	}
}

// rateLimitScope partitions budgets so that e.g. registration attempts do not
// consume the login budget for the same IP address.
func rateLimitScope(path string) string {
	switch {
	case path == "/api":
		return "register"
	case strings.HasSuffix(path, "/login/2fa"),
		strings.HasSuffix(path, "/login/recovery"):
		// These endpoints verify the login password; share the login budget
		// so they cannot multiply password-guessing attempts.
		return "login"
	case strings.HasSuffix(path, "/key-transfer/envelope"):
		return "keytransferfetch"
	case strings.HasSuffix(path, "/key-transfer/request"):
		return "keytransferrequest"
	case strings.HasSuffix(path, "/key-transfer/approve"):
		return "keytransferapprove"
	case strings.HasSuffix(path, "/key-transfer/deny"):
		return "keytransferdeny"
	case strings.HasSuffix(path, "/key-transfer/redeem"):
		return "keytransferredeem"
	case strings.HasSuffix(path, "/key-transfer"):
		return "keytransfer"
	case strings.HasSuffix(path, "/login/webauthn/begin"), strings.HasSuffix(path, "/login/webauthn/finish"):
		// begin verifies the login password; share the login budget with the
		// other password-checking endpoints. finish has no password check but
		// completing a login refunds the budget below.
		return "login"
	case strings.HasSuffix(path, "/login"):
		return "login"
	default:
		return "auth"
	}
}

// ipFromAddr extracts the IP from a "host:port" RemoteAddr, handling IPv6.
func ipFromAddr(addr string) string {
	host, _, err := net.SplitHostPort(addr)
	if err != nil {
		return strings.Trim(addr, "[]")
	}
	return host
}

// isTrustedProxy reports whether ip is listed in TRUSTED_PROXIES. Forwarded
// headers are only honored when the direct peer is a configured proxy.
func isTrustedProxy(ipStr string) bool {
	ip := net.ParseIP(ipStr)
	if ip == nil {
		return false
	}
	for _, raw := range strings.Split(os.Getenv("TRUSTED_PROXIES"), ",") {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			continue
		}
		if strings.Contains(raw, "/") {
			if _, cidr, err := net.ParseCIDR(raw); err == nil && cidr.Contains(ip) {
				return true
			}
			continue
		}
		if proxy := net.ParseIP(raw); proxy != nil && proxy.Equal(ip) {
			return true
		}
	}
	return false
}

// getClientIP extracts the client IP address from the request.
//
// X-Forwarded-For / X-Real-IP are only trusted when the request comes from a
// proxy listed in TRUSTED_PROXIES; otherwise clients could spoof the header and
// bypass IP-based rate limiting.
func getClientIP(r *http.Request) string {
	remoteIP := ipFromAddr(r.RemoteAddr)
	if !isTrustedProxy(remoteIP) {
		return remoteIP
	}

	// Walk the chain right-to-left, skipping known proxies. The first address
	// that is not a trusted proxy is the real client.
	hops := strings.Split(r.Header.Get("X-Forwarded-For"), ",")
	for i := len(hops) - 1; i >= 0; i-- {
		ip := strings.TrimSpace(hops[i])
		if net.ParseIP(ip) == nil {
			continue
		}
		if i == 0 || !isTrustedProxy(ip) {
			return ip
		}
	}

	if xri := strings.TrimSpace(r.Header.Get("X-Real-IP")); net.ParseIP(xri) != nil {
		return xri
	}
	return remoteIP
}

// parseToken validates a JWT and extracts the fingerprint and session version.
func (s *Server) parseToken(tokenStr string) (string, int64, error) {
	token, err := jwt.Parse(tokenStr, func(t *jwt.Token) (any, error) {
		if _, ok := t.Method.(*jwt.SigningMethodHMAC); !ok {
			return nil, fmt.Errorf("unexpected signing method")
		}
		return s.JWTKey, nil
	},
		jwt.WithValidMethods([]string{jwt.SigningMethodHS256.Alg()}),
		jwt.WithIssuer(tokenIssuer),
		jwt.WithAudience(tokenAudience),
		jwt.WithExpirationRequired(),
	)
	if err != nil {
		return "", 0, err
	}
	claims, ok := token.Claims.(jwt.MapClaims)
	if !ok || !token.Valid {
		return "", 0, fmt.Errorf("invalid token")
	}
	fp, ok := claims["fp"].(string)
	if !ok || fp == "" {
		return "", 0, fmt.Errorf("missing fp claim")
	}
	var sv int64
	if v, ok := claims["sv"].(float64); ok {
		sv = int64(v)
	}
	return fp, sv, nil
}

func (s *Server) verifyToken(r *http.Request) (string, int64, error) {
	cookie, err := r.Cookie("webpass_auth")
	if err != nil || cookie.Value == "" {
		return "", 0, fmt.Errorf("missing auth cookie")
	}
	return s.parseToken(cookie.Value)
}

// checkSessionLimits verifies the session hasn't exceeded hard or soft limits,
// and that it has not been revoked via a session_version bump.
// Hard limit: sessionDuration (e.g., 30 min) from login_time
// Soft limit: softLimit (5 min) from last_activity (browser close detection)
func (s *Server) checkSessionLimits(ctx context.Context, fp string, tokenVersion int64) error {
	sessionInfo, err := s.Q.GetSessionInfo(ctx, fp)
	if err != nil {
		// Fail closed: a token for a deleted account (or a DB error) must
		// not grant access.
		if errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("unauthorized")
		}
		slog.Error("session info lookup failed", "error", err)
		return fmt.Errorf("unauthorized")
	}

	// A version mismatch means the token was issued before a password / 2FA
	// change or an explicit "log out everywhere".
	if tokenVersion != sessionInfo.SessionVersion {
		return fmt.Errorf("session revoked (please login again)")
	}

	now := time.Now()

	// If no login_time, this is a new session - allow access (will be set on login)
	if sessionInfo.LoginTime == nil {
		return nil
	}

	// Check hard limit: session must not exceed sessionDuration from login_time
	hardExpiry := sessionInfo.LoginTime.Add(s.hardLimit)
	if now.After(hardExpiry) {
		return fmt.Errorf("session expired (hard limit)")
	}

	// Check soft limit: must not be away for more than softLimit from last_activity
	// Only check if last_activity exists and is not too old
	if sessionInfo.LastActivity != nil {
		softExpiry := sessionInfo.LastActivity.Add(s.softLimit)
		if now.After(softExpiry) {
			return fmt.Errorf("session expired (please login again)")
		}
	}

	return nil
}

// isHTTPSRequest reports whether the request reached us over HTTPS, either
// directly (TLS) or via a reverse proxy signalling X-Forwarded-Proto. Like
// X-Forwarded-For, the header is only honored when the direct peer is listed in
// TRUSTED_PROXIES; otherwise any client could claim HTTPS.
func isHTTPSRequest(r *http.Request) bool {
	if r == nil {
		return false
	}
	if r.TLS != nil {
		return true
	}
	if !isTrustedProxy(ipFromAddr(r.RemoteAddr)) {
		return false
	}
	return strings.EqualFold(strings.TrimSpace(r.Header.Get("X-Forwarded-Proto")), "https")
}

// setAuthCookie sets the httpOnly authentication cookie
func (s *Server) setAuthCookie(w http.ResponseWriter, r *http.Request, token string) {
	cookie := http.Cookie{
		Name:     "webpass_auth",
		Value:    token,
		Path:     "/api",
		HttpOnly: true,
		Secure:   true,
		SameSite: s.cookieSameSite(),
	}
	http.SetCookie(w, &cookie)
}

// clearAuthCookie clears the authentication cookie
func (s *Server) clearAuthCookie(w http.ResponseWriter, r *http.Request) {
	cookie := http.Cookie{
		Name:     "webpass_auth",
		Value:    "",
		Path:     "/api",
		HttpOnly: true,
		Secure:   true,
		SameSite: s.cookieSameSite(),
		MaxAge:   -1, // Delete immediately
	}
	http.SetCookie(w, &cookie)
}

// ---------------------------------------------------------------------------
// JSON helpers
// ---------------------------------------------------------------------------

func jsonError(w http.ResponseWriter, msg string, code int) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": msg})
}

func jsonOK(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(v)
}

// fingerprintPattern matches account identifiers accepted at registration.
// It allows PGP fingerprints (16-64 hex chars) as well as the shorter,
// human-readable IDs used by older clients, while excluding anything that
// could be interpreted as a path component or a traversal sequence.
var fingerprintPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)

// validateFingerprint rejects fingerprints that are unsafe to use as an
// account identifier. This is a security boundary: the fingerprint is later
// used as a directory name under GIT_REPO_ROOT.
func validateFingerprint(fp string) error {
	if !fingerprintPattern.MatchString(fp) {
		return fmt.Errorf("invalid fingerprint format")
	}
	// Reject traversal-like identifiers even though they match the charset.
	if strings.Contains(fp, "..") {
		return fmt.Errorf("invalid fingerprint format")
	}
	return nil
}

// validateRepoFingerprint is a stricter filesystem-safety check used on the
// git repo path. It intentionally accepts slightly more than
// validateFingerprint so that accounts created by older versions (which did
// not validate the fingerprint) keep working.
func validateRepoFingerprint(fp string) error {
	if fp == "" || fp == "." || fp == ".." {
		return fmt.Errorf("invalid fingerprint")
	}
	if strings.ContainsAny(fp, "/\\\x00") || strings.Contains(fp, "..") {
		return fmt.Errorf("invalid fingerprint")
	}
	if filepath.IsAbs(fp) {
		return fmt.Errorf("invalid fingerprint")
	}
	return nil
}

// validatePassword enforces the server-side password policy. bcrypt only uses
// the first 72 bytes, so longer inputs are rejected rather than silently
// truncated.
func validatePassword(pw string) error {
	if strings.TrimSpace(pw) == "" {
		return fmt.Errorf("password is required")
	}
	if len(pw) < minPasswordLength {
		return fmt.Errorf("password must be at least %d characters", minPasswordLength)
	}
	if len(pw) > maxPasswordLength {
		return fmt.Errorf("password must be at most %d bytes", maxPasswordLength)
	}
	return nil
}

const (
	minPasswordLength = 12
	maxPasswordLength = 72
)

// fingerprintFromKey computes a short fingerprint from a public key string.
func fingerprintFromKey(publicKey string) string {
	h := sha256.Sum256([]byte(publicKey))
	return hex.EncodeToString(h[:8]) // first 16 hex chars
}

// ---------------------------------------------------------------------------
// POST /api — create user
// ---------------------------------------------------------------------------

func (s *Server) handleCreateUser(w http.ResponseWriter, r *http.Request) {
	// Determine registration mode for logging
	mode := "open"
	if s.Registration != nil {
		if !s.Registration.IsEnabled() {
			mode = "disabled"
		} else if s.Registration.IsProtected() {
			mode = "protected"
		}
	}

	// Check if registration is enabled
	if s.Registration != nil && !s.Registration.IsEnabled() {
		jsonError(w, "registration is disabled", http.StatusForbidden)
		return
	}

	var body struct {
		Password            string `json:"password"`
		PublicKey           string `json:"public_key"`
		Fingerprint         string `json:"fingerprint"`
		Email               string `json:"email"`
		EncryptedPrivateKey string `json:"encrypted_private_key"`
		WrappedDek          string `json:"wrapped_dek"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		jsonError(w, "invalid json", http.StatusBadRequest)
		return
	}
	if body.Password == "" || body.PublicKey == "" {
		jsonError(w, "password and public_key required", http.StatusBadRequest)
		return
	}
	if err := validatePassword(body.Password); err != nil {
		jsonError(w, err.Error(), http.StatusBadRequest)
		return
	}
	// New clients register with a login email and the wrapped private key so
	// the browser never needs local persistence. Legacy API clients that omit
	// both are still accepted; supplying only one is rejected.
	var normEmail string
	if body.Email != "" || body.EncryptedPrivateKey != "" {
		if body.Email == "" || body.EncryptedPrivateKey == "" {
			jsonError(w, "email and encrypted_private_key are required together", http.StatusBadRequest)
			return
		}
		var err error
		normEmail, err = normalizeEmail(body.Email)
		if err != nil {
			jsonError(w, err.Error(), http.StatusBadRequest)
			return
		}
		if err := validateWrappedPrivateKey(body.EncryptedPrivateKey); err != nil {
			jsonError(w, err.Error(), http.StatusBadRequest)
			return
		}
		if body.WrappedDek != "" {
			if err := validateWrappedDek(body.WrappedDek); err != nil {
				jsonError(w, err.Error(), http.StatusBadRequest)
				return
			}
		}
	} else if body.WrappedDek != "" {
		jsonError(w, "wrapped_dek requires email and encrypted_private_key", http.StatusBadRequest)
		return
	}

	// If registration is protected (TOTP secret set), validate registration code
	if s.Registration != nil && s.Registration.IsProtected() {
		code := r.Header.Get("X-Registration-Code")
		if code == "" {
			slog.Warn("registration rejected: code missing", "fingerprint", body.Fingerprint)
			jsonError(w, "registration code required", http.StatusUnauthorized)
			return
		}
		if s.Registration.Locked() {
			slog.Warn("registration code locked: too many failed guesses")
			http.Error(w, "too many failed registration codes, please try again later", http.StatusTooManyRequests)
			return
		}
		if !s.Registration.ValidateCode(code) {
			slog.Warn("registration rejected: invalid code", "fingerprint", body.Fingerprint)
			jsonError(w, "invalid or expired registration code", http.StatusUnauthorized)
			return
		}
	}

	if normEmail != "" {
		// Check uniqueness only after the registration code so a protected
		// server does not reveal whether an email is registered.
		if _, err := s.Q.GetUserByEmail(r.Context(), normEmail); err == nil {
			jsonError(w, "email already exists", http.StatusConflict)
			return
		} else if !errors.Is(err, sql.ErrNoRows) {
			slog.Error("lookup email before registration", "error", err)
			jsonError(w, "internal error", http.StatusInternalServerError)
			return
		}
	}

	fp := body.Fingerprint
	if fp == "" {
		fp = fingerprintFromKey(body.PublicKey)
	}
	if err := validateFingerprint(fp); err != nil {
		slog.Warn("registration rejected: invalid fingerprint", "fingerprint", fp)
		jsonError(w, "invalid fingerprint", http.StatusBadRequest)
		return
	}

	hash, err := bcrypt.GenerateFromPassword([]byte(body.Password), s.bcryptCost)
	if err != nil {
		slog.Error("bcrypt hash", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}

	sessionVersion, err := newSessionVersion()
	if err != nil {
		slog.Error("create session version", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	if err := s.Q.CreateUser(r.Context(), dbgen.CreateUserParams{
		Fingerprint:         fp,
		PasswordHash:        string(hash),
		PublicKey:           body.PublicKey,
		GpgID:               &fp,
		SessionVersion:      sessionVersion,
		Email:               normEmail,
		EncryptedPrivateKey: body.EncryptedPrivateKey,
		WrappedDek:          body.WrappedDek,
	}); err != nil {
		if strings.Contains(err.Error(), "idx_users_email_lower") {
			jsonError(w, "email already exists", http.StatusConflict)
			return
		}
		if strings.Contains(err.Error(), "UNIQUE constraint") {
			jsonError(w, "user already exists", http.StatusConflict)
			return
		}
		slog.Error("create user", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}

	// Log successful registration with mode
	slog.Info("registration: new account created", "mode", mode, "fingerprint", fp)
	s.audit(r, fp, "register", "mode="+mode)

	w.WriteHeader(http.StatusCreated)
	jsonOK(w, map[string]string{"fingerprint": fp})
}

// ---------------------------------------------------------------------------
// GET /api/{fingerprint} — check if user exists
// ---------------------------------------------------------------------------

func (s *Server) handleGetUser(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")
	if fp == "" {
		jsonError(w, "fingerprint required", http.StatusBadRequest)
		return
	}

	user, err := s.Q.GetUser(r.Context(), fp)
	if err != nil {
		if err == sql.ErrNoRows {
			jsonError(w, "user not found", http.StatusNotFound)
			return
		}
		slog.Error("get user", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}

	jsonOK(w, map[string]string{
		"exists":      "true",
		"public_key":  user.PublicKey,
		"fingerprint": user.Fingerprint,
	})
}

// ---------------------------------------------------------------------------
// POST /api/{fingerprint}/login — login
// ---------------------------------------------------------------------------

func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")
	var body struct {
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		jsonError(w, "invalid json", http.StatusBadRequest)
		return
	}

	user, err := s.Q.GetUser(r.Context(), fp)
	if err != nil {
		// Perform a dummy bcrypt comparison so unknown accounts take the same
		// time as wrong passwords (prevents timing-based enumeration).
		_ = bcrypt.CompareHashAndPassword(s.dummyHash, []byte(body.Password))
		// Unknown account: log under the shared "" bucket so unauthenticated
		// callers cannot create audit keys by inventing fingerprints.
		s.audit(r, "", "login_failed", "unknown_account")
		jsonError(w, "invalid credentials", http.StatusUnauthorized)
		return
	}

	if err := bcrypt.CompareHashAndPassword([]byte(user.PasswordHash), []byte(body.Password)); err != nil {
		s.audit(r, fp, "login_failed", "invalid_credentials")
		jsonError(w, "invalid credentials", http.StatusUnauthorized)
		return
	}

	totpEnabled := user.TotpEnabled != nil && *user.TotpEnabled == 1
	webauthnEnabled := false
	if s.WebAuthn != nil {
		count, err := s.Q.CountWebAuthnCredentials(r.Context(), fp)
		if err != nil {
			slog.Error("count webauthn credentials", "error", err)
		} else {
			webauthnEnabled = count > 0
		}
	}
	if totpEnabled || webauthnEnabled {
		jsonOK(w, map[string]any{
			"requires_2fa": true,
			"totp":         totpEnabled,
			"webauthn":     webauthnEnabled,
		})
		return
	}

	// Update login_time on successful login
	if err := s.Q.UpdateLoginTime(r.Context(), fp); err != nil {
		slog.Error("update login time", "error", err)
	}
	s.audit(r, fp, "login_success", "")

	token, err := s.createToken(fp, user.SessionVersion)
	if err != nil {
		slog.Error("create token", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}

	// Set httpOnly cookie. The JWT is never exposed to JavaScript.
	s.setAuthCookie(w, r, token)
	jsonOK(w, map[string]any{"expires_at": time.Now().Add(s.hardLimit).Unix()})
}

// ---------------------------------------------------------------------------
// POST /api/{fingerprint}/login/2fa — complete 2FA login
// ---------------------------------------------------------------------------

func (s *Server) handleLogin2FA(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")
	var body struct {
		Password string `json:"password"`
		TOTPCode string `json:"totp_code"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		jsonError(w, "invalid json", http.StatusBadRequest)
		return
	}

	user, err := s.Q.GetUser(r.Context(), fp)
	if err != nil {
		_ = bcrypt.CompareHashAndPassword(s.dummyHash, []byte(body.Password))
		// Unknown account: log under the shared "" bucket so unauthenticated
		// callers cannot create audit keys by inventing fingerprints.
		s.audit(r, "", "login_failed", "unknown_account")
		jsonError(w, "invalid credentials", http.StatusUnauthorized)
		return
	}

	if err := bcrypt.CompareHashAndPassword([]byte(user.PasswordHash), []byte(body.Password)); err != nil {
		s.audit(r, fp, "login_failed", "invalid_credentials")
		jsonError(w, "invalid credentials", http.StatusUnauthorized)
		return
	}

	if user.TotpSecret == nil || *user.TotpSecret == "" {
		s.audit(r, fp, "login_2fa_failed", "invalid_code")
		jsonError(w, "invalid 2fa code", http.StatusUnauthorized)
		return
	}

	secret, err := s.Secrets.DecryptString(*user.TotpSecret)
	if err != nil {
		slog.Error("decrypt totp secret", "fingerprint", fp, "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}

	step, ok := validateTOTPCode(secret, body.TOTPCode, user.LastTotpStep)
	if !ok {
		s.audit(r, fp, "login_2fa_failed", "invalid_code")
		jsonError(w, "invalid 2fa code", http.StatusUnauthorized)
		return
	}

	// Claim the accepted step atomically (replay protection). The read above
	// is not enough: two concurrent requests with the same code could both
	// pass it, so exactly one UPDATE may win.
	claimed, err := s.Q.ClaimTOTPStep(r.Context(), dbgen.ClaimTOTPStepParams{
		Step:        step,
		Fingerprint: fp,
	})
	if err != nil {
		slog.Error("claim totp step", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	if claimed != 1 {
		s.audit(r, fp, "login_2fa_failed", "replayed_code")
		jsonError(w, "invalid 2fa code", http.StatusUnauthorized)
		return
	}

	// Legacy plaintext secrets are transparently upgraded to the encrypted format.
	if !strings.HasPrefix(*user.TotpSecret, totpSecretPrefix) {
		encrypted, encErr := s.Secrets.EncryptString(secret)
		if encErr != nil {
			slog.Error("encrypt totp secret", "error", encErr)
			jsonError(w, "internal error", http.StatusInternalServerError)
			return
		}
		if err := s.Q.UpdateUserTOTP(r.Context(), dbgen.UpdateUserTOTPParams{
			TotpSecret:   &encrypted,
			TotpEnabled:  user.TotpEnabled,
			LastTotpStep: step,
			Fingerprint:  fp,
		}); err != nil {
			slog.Error("upgrade totp secret", "error", err)
			jsonError(w, "internal error", http.StatusInternalServerError)
			return
		}
	}

	// Update login_time on successful 2FA login
	if err := s.Q.UpdateLoginTime(r.Context(), fp); err != nil {
		slog.Error("update login time", "error", err)
	}
	s.audit(r, fp, "login_2fa_success", "")

	token, err := s.createToken(fp, user.SessionVersion)
	if err != nil {
		slog.Error("create token", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}

	// Set httpOnly cookie. The JWT is never exposed to JavaScript.
	s.setAuthCookie(w, r, token)
	jsonOK(w, map[string]any{"expires_at": time.Now().Add(s.hardLimit).Unix()})
}

// ---------------------------------------------------------------------------
// POST /api/logout — clear auth cookie
// ---------------------------------------------------------------------------

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	if fp, _, err := s.verifyToken(r); err == nil {
		s.audit(r, fp, "logout", "")
	}

	s.clearAuthCookie(w, r)

	// Rotate the CSRF cookie instead of clearing it: the SPA stays on the
	// same page after logout and needs a token for the next login. The CSRF
	// cookie is a double-submit token, not an authentication credential.
	cookie := http.Cookie{
		Name:     csrfTokenCookie,
		Value:    generateCSRFToken(),
		Path:     "/",
		HttpOnly: false,
		Secure:   true,
		SameSite: s.cookieSameSite(),
	}
	http.SetCookie(w, &cookie)
	if s.frontendOrigin != "" {
		w.Header().Set(csrfTokenHeader, cookie.Value)
	}

	jsonOK(w, map[string]string{"status": "logged out"})
}

// ---------------------------------------------------------------------------
// POST /api/{fingerprint}/totp/setup — begin TOTP setup
// ---------------------------------------------------------------------------

func (s *Server) handleTOTPSetup(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")
	var body struct {
		CurrentPassword string `json:"current_password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		jsonError(w, "invalid json", http.StatusBadRequest)
		return
	}
	if body.CurrentPassword == "" {
		jsonError(w, "current_password required", http.StatusBadRequest)
		return
	}
	user, err := s.Q.GetUser(r.Context(), fp)
	if err != nil {
		jsonError(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if err := bcrypt.CompareHashAndPassword([]byte(user.PasswordHash), []byte(body.CurrentPassword)); err != nil {
		jsonError(w, "invalid current password", http.StatusUnauthorized)
		return
	}

	s.audit(r, fp, "totp_setup", "")
	key, err := totp.Generate(totp.GenerateOpts{
		Issuer:      "WebPass",
		AccountName: fp,
	})
	if err != nil {
		slog.Error("generate totp", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	jsonOK(w, map[string]string{
		"secret": key.Secret(),
		"url":    key.URL(),
	})
}

// ---------------------------------------------------------------------------
// POST /api/{fingerprint}/totp/confirm — confirm TOTP setup
// ---------------------------------------------------------------------------

func (s *Server) handleTOTPConfirm(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")
	var body struct {
		Secret          string `json:"secret"`
		Code            string `json:"code"`
		CurrentPassword string `json:"current_password"`
		CurrentCode     string `json:"current_code"`
		MFAReauthToken  string `json:"mfa_reauth_token"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		jsonError(w, "invalid json", http.StatusBadRequest)
		return
	}
	if body.CurrentPassword == "" {
		jsonError(w, "current_password required", http.StatusBadRequest)
		return
	}

	user, err := s.Q.GetUser(r.Context(), fp)
	if err != nil {
		jsonError(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if err := bcrypt.CompareHashAndPassword([]byte(user.PasswordHash), []byte(body.CurrentPassword)); err != nil {
		jsonError(w, "invalid current password", http.StatusUnauthorized)
		return
	}
	// Replacing/adding a second factor must prove the existing factor when
	// one is already configured (prevents stolen-session + password takeover).
	if !s.requireStepUpMFA(w, r, user, body.CurrentCode, body.MFAReauthToken) {
		return
	}

	if err := validateTOTPSecret(body.Secret); err != nil {
		jsonError(w, err.Error(), http.StatusBadRequest)
		return
	}
	step, ok := matchTOTPCode(body.Secret, body.Code)
	if !ok {
		jsonError(w, "invalid totp code", http.StatusBadRequest)
		return
	}

	encrypted, err := s.Secrets.EncryptString(body.Secret)
	if err != nil {
		slog.Error("encrypt totp secret", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}

	enabled := int64(1)
	// Allow the confirmation code to be used once for the next login, but
	// reject it (and older steps) afterwards. Using the matched step (instead
	// of "current - 1") keeps this correct across a 30-second boundary.
	lastStep := step - 1
	if lastStep < 0 {
		lastStep = 0
	}

	codes, hashes, err := generateRecoveryCodes()
	if err != nil {
		slog.Error("generate recovery codes", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}

	tx, err := s.DB.BeginTx(r.Context(), nil)
	if err != nil {
		slog.Error("begin totp transaction", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	qtx := s.Q.WithTx(tx)
	if err := qtx.UpdateUserTOTP(r.Context(), dbgen.UpdateUserTOTPParams{
		TotpSecret:   &encrypted,
		TotpEnabled:  &enabled,
		LastTotpStep: lastStep,
		Fingerprint:  fp,
	}); err != nil {
		_ = tx.Rollback()
		slog.Error("update totp", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	if err := qtx.DeleteRecoveryCodes(r.Context(), fp); err != nil {
		_ = tx.Rollback()
		slog.Error("delete old recovery codes", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	for _, hash := range hashes {
		if err := qtx.InsertRecoveryCode(r.Context(), dbgen.InsertRecoveryCodeParams{
			Fingerprint: fp,
			CodeHash:    hash,
		}); err != nil {
			_ = tx.Rollback()
			slog.Error("insert recovery code", "error", err)
			jsonError(w, "internal error", http.StatusInternalServerError)
			return
		}
	}
	if err := tx.Commit(); err != nil {
		slog.Error("commit totp transaction", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}

	s.audit(r, fp, "totp_enabled", "")

	// Rotate the session so tokens issued before 2FA was enabled are no longer
	// valid, while keeping the current device logged in.
	token, err := s.rotateSession(r, fp)
	if err != nil {
		slog.Error("rotate session after totp confirm", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	s.setAuthCookie(w, r, token)

	jsonOK(w, map[string]any{
		"enabled":        true,
		"recovery_codes": codes,
		"expires_at":     time.Now().Add(s.hardLimit).Unix(),
	})
}

// rotateSession bumps the user's session version (invalidating all existing
// tokens) and returns a fresh token for the new version.
func (s *Server) rotateSession(r *http.Request, fp string) (string, error) {
	ctx := r.Context()
	if err := s.Q.BumpSessionVersion(ctx, fp); err != nil {
		return "", err
	}
	info, err := s.Q.GetSessionInfo(ctx, fp)
	if err != nil {
		return "", err
	}
	return s.createToken(fp, info.SessionVersion)
}

// ---------------------------------------------------------------------------
// GET /api/version — get version information
// ---------------------------------------------------------------------------

func (s *Server) handleVersion(w http.ResponseWriter, r *http.Request) {
	jsonOK(w, map[string]string{
		"version":    s.Version,
		"commit":     s.Commit,
		"build_time": s.BuildTime,
	})
}

// ---------------------------------------------------------------------------
// GET /api/{fingerprint}/entries — list entries
// ---------------------------------------------------------------------------

func (s *Server) handleListEntries(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")
	entries, err := s.Q.ListEntries(r.Context(), fp)
	if err != nil {
		slog.Error("list entries", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}

	type entryItem struct {
		Path    string     `json:"path"`
		Created *time.Time `json:"created"`
		Updated *time.Time `json:"updated"`
	}
	items := make([]entryItem, len(entries))
	for i, e := range entries {
		items[i] = entryItem{Path: e.Path, Created: e.Created, Updated: e.Updated}
	}
	jsonOK(w, map[string]any{"entries": items})
}

// ---------------------------------------------------------------------------
// Path validation
// ---------------------------------------------------------------------------

// validateEntryPath validates and cleans an entry path.
// It rejects path traversal (..), null bytes, absolute paths, and empty segments.
func validateEntryPath(path string) (string, error) {
	if path == "" {
		return "", fmt.Errorf("path is required")
	}

	// Reject null bytes
	if strings.ContainsRune(path, '\x00') {
		return "", fmt.Errorf("invalid characters in path")
	}

	// Reject path traversal
	if strings.Contains(path, "..") {
		return "", fmt.Errorf("path traversal not allowed")
	}

	// Reject absolute paths
	if strings.HasPrefix(path, "/") {
		return "", fmt.Errorf("absolute paths not allowed")
	}

	// Clean and validate structure
	cleaned := filepath.Clean(path)
	if cleaned == "." || cleaned == "/" {
		return "", fmt.Errorf("invalid path")
	}

	// Validate path segments
	segments := strings.Split(cleaned, "/")
	for _, seg := range segments {
		if seg == "" {
			return "", fmt.Errorf("empty path segment")
		}
		// Reject control characters
		for _, c := range seg {
			if c < 32 || c == 127 {
				return "", fmt.Errorf("invalid characters in path")
			}
		}
	}

	return cleaned, nil
}

// ---------------------------------------------------------------------------
// GET /api/{fingerprint}/entries/{path...} — get entry blob
// ---------------------------------------------------------------------------

func (s *Server) handleGetEntry(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")
	path := r.PathValue("path")
	if path == "" {
		jsonError(w, "path required", http.StatusBadRequest)
		return
	}

	cleanPath, err := validateEntryPath(path)
	if err != nil {
		jsonError(w, err.Error(), http.StatusBadRequest)
		return
	}

	entry, err := s.Q.GetEntry(r.Context(), dbgen.GetEntryParams{
		Fingerprint: fp,
		Path:        cleanPath,
	})
	if err != nil {
		jsonError(w, "not found", http.StatusNotFound)
		return
	}

	w.Header().Set("Content-Type", "application/octet-stream")
	_, _ = w.Write(entry.Content)
}

// ---------------------------------------------------------------------------
// PUT /api/{fingerprint}/entries/{path...} — create/update entry
// ---------------------------------------------------------------------------

func (s *Server) handlePutEntry(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")
	path := r.PathValue("path")
	if path == "" {
		jsonError(w, "path required", http.StatusBadRequest)
		return
	}

	cleanPath, err := validateEntryPath(path)
	if err != nil {
		jsonError(w, err.Error(), http.StatusBadRequest)
		return
	}

	// Read one byte past the limit so oversized entries are rejected instead
	// of being silently truncated (which would corrupt the ciphertext).
	content, err := io.ReadAll(io.LimitReader(r.Body, maxEntryBytes+1))
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			jsonError(w, "entry too large", http.StatusRequestEntityTooLarge)
			return
		}
		jsonError(w, "read body failed", http.StatusBadRequest)
		return
	}
	if len(content) > maxEntryBytes {
		jsonError(w, "entry too large", http.StatusRequestEntityTooLarge)
		return
	}
	if len(content) == 0 {
		jsonError(w, "empty body", http.StatusBadRequest)
		return
	}

	if err := s.Q.UpsertEntry(r.Context(), dbgen.UpsertEntryParams{
		Fingerprint: fp,
		Path:        cleanPath,
		Content:     content,
	}); err != nil {
		slog.Error("upsert entry", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}

	w.WriteHeader(http.StatusNoContent)
}

// ---------------------------------------------------------------------------
// DELETE /api/{fingerprint}/entries/{path...} — delete entry
// ---------------------------------------------------------------------------

func (s *Server) handleDeleteEntry(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")
	path := r.PathValue("path")
	if path == "" {
		jsonError(w, "path required", http.StatusBadRequest)
		return
	}

	cleanPath, err := validateEntryPath(path)
	if err != nil {
		jsonError(w, err.Error(), http.StatusBadRequest)
		return
	}

	if err := s.Q.DeleteEntry(r.Context(), dbgen.DeleteEntryParams{
		Fingerprint: fp,
		Path:        cleanPath,
	}); err != nil {
		slog.Error("delete entry", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}

	w.WriteHeader(http.StatusNoContent)
}

// ---------------------------------------------------------------------------
// DELETE /api/{fingerprint}/account — delete user account
// ---------------------------------------------------------------------------

func (s *Server) handleDeleteAccount(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")
	if fp == "" {
		jsonError(w, "fingerprint required", http.StatusBadRequest)
		return
	}

	var body struct {
		CurrentPassword string `json:"current_password"`
		CurrentCode     string `json:"current_code"`
		MFAReauthToken  string `json:"mfa_reauth_token"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		jsonError(w, "invalid json", http.StatusBadRequest)
		return
	}
	if body.CurrentPassword == "" {
		jsonError(w, "current_password required", http.StatusBadRequest)
		return
	}

	ctx := r.Context()

	user, err := s.Q.GetUser(ctx, fp)
	if err != nil {
		jsonError(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	if err := bcrypt.CompareHashAndPassword([]byte(user.PasswordHash), []byte(body.CurrentPassword)); err != nil {
		jsonError(w, "invalid current password", http.StatusUnauthorized)
		return
	}
	if !s.requireStepUpMFA(w, r, user, body.CurrentCode, body.MFAReauthToken) {
		return
	}

	// Delete entries and the user atomically.
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		slog.Error("delete account: begin tx", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	qtx := s.Q.WithTx(tx)
	if err := qtx.DeleteAuditLog(ctx, fp); err != nil {
		_ = tx.Rollback()
		slog.Error("delete account: purge audit log", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	if err := qtx.DeleteRecoveryCodes(ctx, fp); err != nil {
		_ = tx.Rollback()
		slog.Error("delete account: purge recovery codes", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	if err := qtx.DeleteAccountPolicy(ctx, fp); err != nil {
		_ = tx.Rollback()
		slog.Error("delete account: purge policy", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	if err := qtx.DeleteWebAuthnCredentialsForUser(ctx, fp); err != nil {
		_ = tx.Rollback()
		slog.Error("delete account: purge passkeys", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	if err := qtx.DeleteWebAuthnChallengesForUser(ctx, fp); err != nil {
		_ = tx.Rollback()
		slog.Error("delete account: purge webauthn challenges", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	entries, err := qtx.ListEntries(ctx, fp)
	if err != nil {
		_ = tx.Rollback()
		slog.Error("delete account: list entries", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	for _, entry := range entries {
		if err := qtx.DeleteEntry(ctx, dbgen.DeleteEntryParams{
			Fingerprint: fp,
			Path:        entry.Path,
		}); err != nil {
			_ = tx.Rollback()
			slog.Error("delete account: delete entry", "path", entry.Path, "error", err)
			jsonError(w, "internal error", http.StatusInternalServerError)
			return
		}
	}
	if err := qtx.DeleteUser(ctx, fp); err != nil {
		_ = tx.Rollback()
		slog.Error("delete user", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	if err := tx.Commit(); err != nil {
		slog.Error("delete account: commit", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	s.KeyTransfers.DeleteForUser(fp)

	s.audit(r, fp, "account_delete", "")

	// Delete git repo folder if it exists
	if s.GitService != nil {
		repoPath, err := s.GitService.repoDir(fp)
		if err != nil {
			slog.Warn("delete git repo: refusing unsafe fingerprint", "fingerprint", fp, "error", err)
		} else if _, err := os.Stat(repoPath); err == nil {
			if err := os.RemoveAll(repoPath); err != nil {
				slog.Error("delete git repo", "error", err)
			}
			slog.Info("Permanently Delete Account: git repo removed from disk", "fingerprint", fp)
		}
	}

	slog.Info("Permanently Delete Account: user and entries removed from database", "fingerprint", fp)
	s.clearAuthCookie(w, r)

	w.WriteHeader(http.StatusNoContent)
}

// ---------------------------------------------------------------------------
// POST /api/{fingerprint}/password — change password
// ---------------------------------------------------------------------------

func (s *Server) handleChangePassword(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")

	// Log every attempt, successful or not. Never include password material.
	logFailure := func(reason string) {
		s.audit(r, fp, "password_change_failed", reason)
		slog.Warn("password change failed", "fingerprint", fp, "reason", reason, "ip", getClientIP(r))
	}

	if fp == "" {
		logFailure("missing_fingerprint")
		jsonError(w, "fingerprint required", http.StatusBadRequest)
		return
	}

	var body struct {
		CurrentPassword string `json:"current_password"`
		NewPassword     string `json:"new_password"`
		WrappedDek      string `json:"wrapped_dek"`
		CurrentCode     string `json:"current_code"`
		MFAReauthToken  string `json:"mfa_reauth_token"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		logFailure("invalid_json")
		jsonError(w, "invalid json", http.StatusBadRequest)
		return
	}

	if body.CurrentPassword == "" || body.NewPassword == "" {
		logFailure("missing_fields")
		jsonError(w, "current_password and new_password required", http.StatusBadRequest)
		return
	}
	if err := validatePassword(body.NewPassword); err != nil {
		logFailure("password_policy: " + err.Error())
		jsonError(w, err.Error(), http.StatusBadRequest)
		return
	}
	if body.WrappedDek != "" {
		if err := validateWrappedDek(body.WrappedDek); err != nil {
			logFailure("invalid_wrapped_dek")
			jsonError(w, err.Error(), http.StatusBadRequest)
			return
		}
	}

	// Get user to verify current password
	user, err := s.Q.GetUser(r.Context(), fp)
	if err != nil {
		logFailure("unknown_account")
		jsonError(w, "invalid credentials", http.StatusUnauthorized)
		return
	}

	// Verify current password
	if err := bcrypt.CompareHashAndPassword([]byte(user.PasswordHash), []byte(body.CurrentPassword)); err != nil {
		logFailure("invalid_current_password")
		jsonError(w, "invalid current password", http.StatusUnauthorized)
		return
	}
	if !s.requireStepUpMFA(w, r, user, body.CurrentCode, body.MFAReauthToken) {
		logFailure("mfa_required")
		return
	}

	// Generate new password hash
	newHash, err := bcrypt.GenerateFromPassword([]byte(body.NewPassword), s.bcryptCost)
	if err != nil {
		slog.Error("password change: bcrypt hash failed", "fingerprint", fp, "error", err)
		logFailure("hash_error")
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}

	// Update password (and the rewritten DEK wrapper, when provided) atomically.
	tx, err := s.DB.BeginTx(r.Context(), nil)
	if err != nil {
		slog.Error("password change: begin tx failed", "fingerprint", fp, "error", err)
		logFailure("update_error")
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	qtx := s.Q.WithTx(tx)
	if err := qtx.UpdatePassword(r.Context(), dbgen.UpdatePasswordParams{
		PasswordHash: string(newHash),
		Fingerprint:  fp,
	}); err != nil {
		_ = tx.Rollback()
		slog.Error("password change: update failed", "fingerprint", fp, "error", err)
		logFailure("update_error")
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	if body.WrappedDek != "" {
		if err := qtx.UpdateUserWrappedDek(r.Context(), dbgen.UpdateUserWrappedDekParams{
			WrappedDek:  body.WrappedDek,
			Fingerprint: fp,
		}); err != nil {
			_ = tx.Rollback()
			slog.Error("password change: update wrapped dek failed", "fingerprint", fp, "error", err)
			logFailure("update_error")
			jsonError(w, "internal error", http.StatusInternalServerError)
			return
		}
	}
	if err := tx.Commit(); err != nil {
		slog.Error("password change: commit failed", "fingerprint", fp, "error", err)
		logFailure("update_error")
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}

	// Revoke every session issued with the old password.
	if err := s.Q.BumpSessionVersion(r.Context(), fp); err != nil {
		slog.Error("password change: session revoke failed", "fingerprint", fp, "error", err)
		logFailure("session_revoke_error")
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	s.clearAuthCookie(w, r)

	s.audit(r, fp, "password_change", "")
	slog.Info("password change succeeded", "fingerprint", fp, "ip", getClientIP(r))
	jsonOK(w, map[string]any{"status": "success", "reauth": true})
}

// ---------------------------------------------------------------------------
// POST /api/{fingerprint}/sessions/revoke — invalidate all sessions
// ---------------------------------------------------------------------------

func (s *Server) handleRevokeSessions(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")
	if fp == "" {
		jsonError(w, "fingerprint required", http.StatusBadRequest)
		return
	}

	if err := s.Q.BumpSessionVersion(r.Context(), fp); err != nil {
		slog.Error("bump session version", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	s.clearAuthCookie(w, r)

	s.audit(r, fp, "sessions_revoke", "")
	slog.Info("all sessions revoked", "fingerprint", fp)
	jsonOK(w, map[string]string{"status": "revoked"})
}

// ---------------------------------------------------------------------------
// POST /api/{fingerprint}/entries/move — move/rename entry
// ---------------------------------------------------------------------------

func (s *Server) handleMoveEntry(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")
	var body struct {
		From string `json:"from"`
		To   string `json:"to"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		jsonError(w, "invalid json", http.StatusBadRequest)
		return
	}
	if body.From == "" || body.To == "" {
		jsonError(w, "from and to required", http.StatusBadRequest)
		return
	}

	cleanFrom, err := validateEntryPath(body.From)
	if err != nil {
		jsonError(w, "invalid from path: "+err.Error(), http.StatusBadRequest)
		return
	}

	cleanTo, err := validateEntryPath(body.To)
	if err != nil {
		jsonError(w, "invalid to path: "+err.Error(), http.StatusBadRequest)
		return
	}

	if err := s.Q.MoveEntry(r.Context(), dbgen.MoveEntryParams{
		Path:        cleanTo,
		Fingerprint: fp,
		Path_2:      cleanFrom,
	}); err != nil {
		slog.Error("move entry", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// ---------------------------------------------------------------------------
// GET /api/{fingerprint}/export — export all entries as tar.gz
// ---------------------------------------------------------------------------

func (s *Server) handleExport(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")
	entries, err := s.Q.ListEntriesContent(r.Context(), fp)
	if err != nil {
		slog.Error("EXPORT: failed", "fingerprint", fp, "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}

	slog.Info("EXPORT: exporting entries", "fingerprint", fp, "entries", len(entries))

	w.Header().Set("Content-Type", "application/gzip")
	w.Header().Set("Content-Disposition", "attachment; filename=\"password-store.tar.gz\"")

	gw := gzip.NewWriter(w)
	defer func() { _ = gw.Close() }()
	tw := tar.NewWriter(gw)
	defer func() { _ = tw.Close() }()

	for _, e := range entries {
		hdr := &tar.Header{
			Name: e.Path + ".gpg",
			Mode: 0600,
			Size: int64(len(e.Content)),
		}
		if e.Updated != nil {
			hdr.ModTime = *e.Updated
		}
		if err := tw.WriteHeader(hdr); err != nil {
			slog.Error("EXPORT: tar write header failed", "fingerprint", fp, "error", err)
			return
		}
		if _, err := tw.Write(e.Content); err != nil {
			slog.Error("EXPORT: tar write content failed", "fingerprint", fp, "error", err)
			return
		}
	}

	s.audit(r, fp, "export", fmt.Sprintf("entries=%d", len(entries)))
	slog.Info("EXPORT: completed", "fingerprint", fp, "entries", len(entries))
}

// ---------------------------------------------------------------------------
// POST /api/{fingerprint}/import — import tar.gz or JSON batch
// ---------------------------------------------------------------------------

// Import limits: bound decompressed size and entry count to prevent gzip
// bombs and unbounded batch imports.
const (
	maxImportEntries    = 10000
	maxImportTotalBytes = int64(100 << 20) // 100 MiB decompressed
	maxEntryBytes       = 1 << 20          // per-entry ciphertext limit
	// maxTarStreamBytes also covers tar headers and padding, and bounds the
	// decompression work for entries that are skipped without being read.
	maxTarStreamBytes = maxImportTotalBytes + 16<<20
)

var errImportTooLarge = errors.New("import too large")

// cappedReader fails with errImportTooLarge once more than limit bytes are read.
type cappedReader struct {
	r         io.Reader
	remaining int64
}

func (c *cappedReader) Read(p []byte) (int, error) {
	if c.remaining <= 0 {
		return 0, errImportTooLarge
	}
	if int64(len(p)) > c.remaining {
		p = p[:c.remaining]
	}
	n, err := c.r.Read(p)
	c.remaining -= int64(n)
	return n, err
}

// handleImport supports two formats:
// 1. Content-Type: application/gzip — binary tar.gz (legacy, for WebPass-to-WebPass)
// 2. Content-Type: application/json — JSON array [{path, content}] (new, for import with re-encryption)
func (s *Server) handleImport(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")
	contentType := r.Header.Get("Content-Type")

	// Check content type to determine format
	if strings.HasPrefix(contentType, "application/json") {
		// New JSON batch format (client-side decrypted and re-encrypted)
		s.handleImportJSON(w, r, fp)
	} else {
		// Legacy tar.gz format (server-side parsing, no re-encryption)
		s.handleImportTarGz(w, r, fp)
	}
}

// handleImportJSON handles JSON batch import (new format)
func (s *Server) handleImportJSON(w http.ResponseWriter, r *http.Request, fp string) {
	var entries []struct {
		Path    string `json:"path"`
		Content any    `json:"content"` // Support both string (armored/base64) and []byte
	}

	if err := json.NewDecoder(r.Body).Decode(&entries); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			slog.Warn("IMPORT JSON: request body too large", "fingerprint", fp)
			jsonError(w, "request body too large", http.StatusRequestEntityTooLarge)
			return
		}
		slog.Error("IMPORT JSON: decode failed", "fingerprint", fp, "error", err)
		jsonError(w, "invalid json", http.StatusBadRequest)
		return
	}

	if len(entries) > maxImportEntries {
		slog.Warn("IMPORT JSON: too many entries", "fingerprint", fp, "count", len(entries))
		jsonError(w, "too many entries in import", http.StatusBadRequest)
		return
	}

	slog.Info("IMPORT JSON: importing entries", "fingerprint", fp, "total", len(entries))

	var count int
	var overwritten int
	var errors []map[string]interface{}

	for _, e := range entries {
		// Validate the destination path before touching the DB. Without this an
		// attacker could store traversal paths that later escape the git repo
		// directory during push (see GitService.exportPasswordStore).
		cleanPath, err := validateEntryPath(e.Path)
		if err != nil {
			slog.Warn("IMPORT JSON: rejected invalid path", "fingerprint", fp, "path", e.Path, "error", err)
			errors = append(errors, map[string]interface{}{
				"path":  e.Path,
				"error": "invalid path",
			})
			continue
		}

		// Check if entry already exists (for overwrite count)
		existing, err := s.Q.GetEntry(r.Context(), dbgen.GetEntryParams{
			Fingerprint: fp,
			Path:        cleanPath,
		})
		if err == nil && existing.Path != "" {
			overwritten++
		}

		// Convert content to bytes (support multiple formats)
		content, err := parseImportContent(e.Content)
		if err != nil {
			slog.Error("IMPORT JSON: content parse failed", "fingerprint", fp, "path", cleanPath, "error", err)
			errors = append(errors, map[string]interface{}{
				"path":  cleanPath,
				"error": "invalid content format",
			})
			continue
		}
		if len(content) > maxEntryBytes {
			errors = append(errors, map[string]interface{}{
				"path":  cleanPath,
				"error": "Entry too large",
			})
			continue
		}

		if err := s.Q.UpsertEntry(r.Context(), dbgen.UpsertEntryParams{
			Fingerprint: fp,
			Path:        cleanPath,
			Content:     content,
		}); err != nil {
			slog.Error("IMPORT JSON: upsert failed", "fingerprint", fp, "path", cleanPath, "error", err)
			errors = append(errors, map[string]interface{}{
				"path":  cleanPath,
				"error": "internal error",
			})
		} else {
			count++
		}
	}

	s.audit(r, fp, "import", fmt.Sprintf("imported=%d overwritten=%d errors=%d", count, overwritten, len(errors)))
	slog.Info("IMPORT JSON: completed", "fingerprint", fp, "imported", count, "overwritten", overwritten, "errors", len(errors))

	// Return partial success (always 200, even with errors)
	jsonOK(w, map[string]interface{}{
		"imported":    count,
		"overwritten": overwritten,
		"errors":      errors,
	})
}

// parseImportContent converts import content from various formats to bytes
// Supports:
// - Base64 string (preferred)
// - Armored PGP text (-----BEGIN PGP MESSAGE-----)
// - Raw bytes
func parseImportContent(content any) ([]byte, error) {
	switch v := content.(type) {
	case string:
		// Check if it's armored PGP
		if strings.HasPrefix(v, "-----BEGIN PGP MESSAGE-----") {
			// Armored PGP text: skip armor headers (Version, Comment, ...)
			// and the CRC-24 checksum line, then decode the base64 body.
			lines := strings.Split(strings.ReplaceAll(v, "\r\n", "\n"), "\n")
			var base64Lines []string
			sawBegin := false
			inBody := false
			for _, rawLine := range lines {
				line := strings.TrimSpace(rawLine)
				if strings.HasPrefix(line, "-----BEGIN PGP MESSAGE-----") {
					sawBegin = true
					continue
				}
				if sawBegin && strings.HasPrefix(line, "-----END PGP MESSAGE-----") {
					break
				}
				if !sawBegin {
					continue
				}
				if !inBody {
					if line == "" {
						inBody = true
					}
					continue
				}
				if line == "" || strings.HasPrefix(line, "=") {
					continue
				}
				base64Lines = append(base64Lines, line)
			}
			if len(base64Lines) == 0 {
				return nil, fmt.Errorf("empty armored pgp content")
			}
			return base64.StdEncoding.DecodeString(strings.Join(base64Lines, ""))
		}
		// Assume it's base64-encoded binary
		return base64.StdEncoding.DecodeString(v)
	case []byte:
		// Raw bytes - return as-is
		return v, nil
	default:
		return nil, fmt.Errorf("unsupported content type: %T", content)
	}
}

// handleImportTarGz handles legacy tar.gz import (original behavior)
func (s *Server) handleImportTarGz(w http.ResponseWriter, r *http.Request, fp string) {
	gr, err := gzip.NewReader(r.Body)
	if err != nil {
		slog.Error("IMPORT TAR.GZ: gzip decode failed", "fingerprint", fp, "error", err)
		jsonError(w, "invalid gzip", http.StatusBadRequest)
		return
	}
	defer func() { _ = gr.Close() }()

	slog.Info("IMPORT TAR.GZ: importing", "fingerprint", fp)

	tr := tar.NewReader(&cappedReader{r: gr, remaining: maxTarStreamBytes})
	var count int
	var totalBytes int64
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			if errors.Is(err, errImportTooLarge) {
				slog.Warn("IMPORT TAR.GZ: decompressed stream exceeds limit", "fingerprint", fp)
				jsonError(w, "import too large", http.StatusRequestEntityTooLarge)
				return
			}
			slog.Error("IMPORT TAR.GZ: tar read failed", "fingerprint", fp, "error", err)
			jsonError(w, "invalid tar", http.StatusBadRequest)
			return
		}
		if hdr.Typeflag != tar.TypeReg {
			continue
		}
		if hdr.Size > maxEntryBytes {
			slog.Warn("IMPORT TAR.GZ: entry too large", "fingerprint", fp, "size", hdr.Size)
			jsonError(w, "entry too large in import", http.StatusRequestEntityTooLarge)
			return
		}
		if count >= maxImportEntries {
			slog.Warn("IMPORT TAR.GZ: too many entries", "fingerprint", fp)
			jsonError(w, "too many entries in import", http.StatusBadRequest)
			return
		}

		// Strip .gpg suffix if present
		path := hdr.Name
		path = strings.TrimSuffix(path, ".gpg")
		path = strings.TrimPrefix(path, "./")
		path = strings.TrimPrefix(path, "/")
		if path == "" {
			continue
		}

		// Reject traversal / absolute / control-character paths before they are
		// persisted. Imported paths are later written under the git repo dir.
		cleanPath, err := validateEntryPath(path)
		if err != nil {
			slog.Warn("IMPORT TAR.GZ: rejected invalid path", "fingerprint", fp, "path", path, "error", err)
			continue
		}

		content, err := io.ReadAll(io.LimitReader(tr, maxEntryBytes))
		if err != nil {
			if errors.Is(err, errImportTooLarge) {
				jsonError(w, "import too large", http.StatusRequestEntityTooLarge)
				return
			}
			slog.Error("IMPORT TAR.GZ: read entry failed", "fingerprint", fp, "path", cleanPath, "error", err)
			jsonError(w, "read entry failed", http.StatusBadRequest)
			return
		}
		totalBytes += int64(len(content))
		if totalBytes > maxImportTotalBytes {
			slog.Warn("IMPORT TAR.GZ: import exceeds size limit", "fingerprint", fp, "bytes", totalBytes)
			jsonError(w, "import too large", http.StatusRequestEntityTooLarge)
			return
		}

		if err := s.Q.UpsertEntry(r.Context(), dbgen.UpsertEntryParams{
			Fingerprint: fp,
			Path:        cleanPath,
			Content:     content,
		}); err != nil {
			slog.Error("IMPORT TAR.GZ: upsert failed", "fingerprint", fp, "path", cleanPath, "error", err)
			jsonError(w, "internal error", http.StatusInternalServerError)
			return
		}
		count++
	}

	s.audit(r, fp, "import", fmt.Sprintf("imported=%d", count))
	slog.Info("IMPORT TAR.GZ: completed", "fingerprint", fp, "imported", count)
	jsonOK(w, map[string]int{"imported": count})
}

// ---------------------------------------------------------------------------
// Git Sync Handlers
// ---------------------------------------------------------------------------

// GET /api/{fingerprint}/git/status — get git sync status
func (s *Server) handleGitStatus(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")

	status, err := s.GitService.GetStatus(r.Context(), fp)
	if err != nil {
		slog.Error("get git status", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}

	jsonOK(w, status)
}

// GET /api/{fingerprint}/git/config — get git config (including encrypted_pat)
func (s *Server) handleGitGetConfig(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")

	config, err := s.Q.GetGitConfig(r.Context(), fp)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			jsonOK(w, map[string]interface{}{
				"configured":            false,
				"repo_url":              "",
				"branch":                "HEAD",
				"auth_type":             "https",
				"encrypted_pat":         "",
				"has_encrypted_pat":     false,
				"encrypted_ssh_key":     "",
				"has_encrypted_ssh_key": false,
			})
			return
		}
		slog.Error("get git config", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}

	jsonOK(w, map[string]interface{}{
		"configured":            true,
		"repo_url":              config.RepoUrl,
		"branch":                config.Branch,
		"auth_type":             config.AuthType,
		"encrypted_pat":         config.EncryptedPat,
		"has_encrypted_pat":     config.EncryptedPat != "",
		"encrypted_ssh_key":     config.EncryptedSshKey,
		"has_encrypted_ssh_key": config.EncryptedSshKey != "",
	})
}

// POST /api/{fingerprint}/git/config — configure git sync
func (s *Server) handleGitConfig(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")

	var body struct {
		RepoURL         string `json:"repo_url"`
		EncryptedPAT    string `json:"encrypted_pat"`
		EncryptedSSHKey string `json:"encrypted_ssh_key"`
		AuthType        string `json:"auth_type"`
		Branch          string `json:"branch"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		jsonError(w, "invalid json", http.StatusBadRequest)
		return
	}

	if body.RepoURL == "" {
		jsonError(w, "repo_url required", http.StatusBadRequest)
		return
	}

	// Auto-detect auth type from URL if not specified
	authType := body.AuthType
	if authType == "" {
		if strings.HasPrefix(body.RepoURL, "git@") || strings.HasPrefix(body.RepoURL, "ssh://") {
			authType = "ssh"
		} else {
			authType = "https"
		}
	}

	// Default branch to HEAD if not specified
	branch := body.Branch
	if branch == "" {
		branch = "HEAD"
	}

	if err := s.GitService.Configure(r.Context(), fp, body.RepoURL, body.EncryptedPAT, body.EncryptedSSHKey, authType, branch); err != nil {
		slog.Warn("GIT CONFIG: rejected", "fingerprint", fp, "error", err)
		jsonError(w, "invalid git configuration", http.StatusBadRequest)
		return
	}

	s.audit(r, fp, "git_config", "auth="+authType)
	slog.Info("GIT CONFIG: successfully configured", "fingerprint", fp, "repo", body.RepoURL, "branch", branch, "auth", authType)
	jsonOK(w, map[string]string{"status": "configured"})
}

// POST /api/{fingerprint}/git/push — push to remote
func (s *Server) handleGitPush(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")

	var body struct {
		Token string `json:"token"`
		Force bool   `json:"force"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)

	// The decrypted credential is sent per request and never cached.
	token := body.Token
	if token == "" {
		jsonError(w, "git token required", http.StatusBadRequest)
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Minute)
	defer cancel()

	result, err := s.GitService.Push(ctx, fp, token, body.Force)
	if err != nil {
		slog.Error("git push", "error", err)
		// Check for structured host key errors
		var hkErr *HostKeyUnknownError
		if errors.As(err, &hkErr) {
			jsonOK(w, map[string]interface{}{
				"status":      "host_key_unknown",
				"host":        hkErr.Host,
				"port":        hkErr.Port,
				"fingerprint": hkErr.Fingerprint,
			})
			return
		}
		var hkcErr *HostKeyChangedError
		if errors.As(err, &hkcErr) {
			jsonOK(w, map[string]interface{}{
				"status":          "host_key_changed",
				"host":            hkcErr.Host,
				"port":            hkcErr.Port,
				"old_fingerprint": hkcErr.OldFingerprint,
				"new_fingerprint": hkcErr.NewFingerprint,
			})
			return
		}
		var conflict *SyncConflictError
		if errors.As(err, &conflict) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]string{
				"error":  conflict.Message,
				"code":   "sync_conflict",
				"reason": conflict.Reason,
			})
			return
		}
		jsonError(w, "push failed", http.StatusInternalServerError)
		return
	}

	jsonOK(w, result)
}

// POST /api/{fingerprint}/git/pull — pull from remote
func (s *Server) handleGitPull(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")

	var body struct {
		Token string `json:"token"`
		Force bool   `json:"force"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)

	// The decrypted credential is sent per request and never cached.
	token := body.Token
	if token == "" {
		jsonError(w, "git token required", http.StatusBadRequest)
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Minute)
	defer cancel()

	result, err := s.GitService.Pull(ctx, fp, token, body.Force)
	if err != nil {
		slog.Error("git pull", "error", err)
		// Check for structured host key errors
		var hkErr *HostKeyUnknownError
		if errors.As(err, &hkErr) {
			jsonOK(w, map[string]interface{}{
				"status":      "host_key_unknown",
				"host":        hkErr.Host,
				"port":        hkErr.Port,
				"fingerprint": hkErr.Fingerprint,
			})
			return
		}
		var hkcErr *HostKeyChangedError
		if errors.As(err, &hkcErr) {
			jsonOK(w, map[string]interface{}{
				"status":          "host_key_changed",
				"host":            hkcErr.Host,
				"port":            hkcErr.Port,
				"old_fingerprint": hkcErr.OldFingerprint,
				"new_fingerprint": hkcErr.NewFingerprint,
			})
			return
		}
		var conflict *SyncConflictError
		if errors.As(err, &conflict) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]string{
				"error":  conflict.Message,
				"code":   "sync_conflict",
				"reason": conflict.Reason,
			})
			return
		}
		jsonError(w, "pull failed", http.StatusInternalServerError)
		return
	}

	jsonOK(w, result)
}

// POST /api/{fingerprint}/git/merge — three-way merge with remote
func (s *Server) handleGitMerge(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")

	var body struct {
		Token       string            `json:"token"`
		Resolutions map[string]string `json:"resolutions"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		jsonError(w, "invalid json", http.StatusBadRequest)
		return
	}
	if body.Token == "" {
		jsonError(w, "git token required", http.StatusBadRequest)
		return
	}
	for _, choice := range body.Resolutions {
		if choice != "local" && choice != "remote" {
			jsonError(w, "invalid resolution", http.StatusBadRequest)
			return
		}
	}

	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Minute)
	defer cancel()

	result, err := s.GitService.Merge(ctx, fp, body.Token, body.Resolutions)
	if err != nil {
		var mergeErr *MergeConflictError
		if errors.As(err, &mergeErr) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(map[string]interface{}{
				"status":        "conflicts",
				"code":          "merge_conflict",
				"error":         mergeErr.Error(),
				"auto_merged":   mergeErr.AutoMerged,
				"remote_commit": mergeErr.RemoteCommit,
				"conflicts":     mergeErr.Conflicts,
			})
			return
		}
		var hkErr *HostKeyUnknownError
		if errors.As(err, &hkErr) {
			jsonOK(w, map[string]interface{}{
				"status":      "host_key_unknown",
				"host":        hkErr.Host,
				"port":        hkErr.Port,
				"fingerprint": hkErr.Fingerprint,
			})
			return
		}
		var hkcErr *HostKeyChangedError
		if errors.As(err, &hkcErr) {
			jsonOK(w, map[string]interface{}{
				"status":          "host_key_changed",
				"host":            hkcErr.Host,
				"port":            hkcErr.Port,
				"old_fingerprint": hkcErr.OldFingerprint,
				"new_fingerprint": hkcErr.NewFingerprint,
			})
			return
		}
		slog.Error("git merge", "error", err)
		jsonError(w, "merge failed", http.StatusInternalServerError)
		return
	}

	jsonOK(w, result)
}

// GET /api/{fingerprint}/git/log — get sync log
func (s *Server) handleGitLog(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")

	logs, err := s.Q.ListGitSyncLog(r.Context(), fp)
	if err != nil {
		slog.Error("get git log", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}

	type logEntry struct {
		ID             int64     `json:"id"`
		Operation      string    `json:"operation"`
		Status         string    `json:"status"`
		Message        string    `json:"message"`
		EntriesChanged int64     `json:"entries_changed"`
		CreatedAt      time.Time `json:"created_at"`
	}

	entries := make([]logEntry, len(logs))
	for i, log := range logs {
		msg := ""
		if log.Message != nil {
			msg = *log.Message
		}
		entriesChanged := int64(0)
		if log.EntriesChanged != nil {
			entriesChanged = *log.EntriesChanged
		}
		entries[i] = logEntry{
			ID:             log.ID,
			Operation:      log.Operation,
			Status:         log.Status,
			Message:        msg,
			EntriesChanged: entriesChanged,
			CreatedAt:      log.CreatedAt,
		}
	}

	jsonOK(w, map[string]any{"logs": entries})
}

// ---------------------------------------------------------------------------
// SSH Known Hosts Handlers
// ---------------------------------------------------------------------------

// POST /api/{fingerprint}/git/trust-hostkey — trust a host key (TOFU)
func (s *Server) handleTrustHostKey(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")

	var body struct {
		Host        string `json:"host"`
		Fingerprint string `json:"fingerprint"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		jsonError(w, "invalid json", http.StatusBadRequest)
		return
	}

	if body.Host == "" || body.Fingerprint == "" {
		jsonError(w, "host and fingerprint required", http.StatusBadRequest)
		return
	}
	if !sshFingerprintPattern.MatchString(body.Fingerprint) || len(body.Host) > 253 {
		jsonError(w, "invalid host or fingerprint", http.StatusBadRequest)
		return
	}

	if err := s.GitService.TrustHostKey(r.Context(), fp, body.Host, body.Fingerprint); err != nil {
		slog.Error("trust host key", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}

	s.audit(r, fp, "git_trust_host", "host="+body.Host)
	jsonOK(w, map[string]string{"status": "trusted"})
}

// GET /api/{fingerprint}/git/trusted-hosts — list trusted hosts
func (s *Server) handleListTrustedHosts(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")

	hosts, err := s.GitService.GetTrustedHosts(r.Context(), fp)
	if err != nil {
		slog.Error("list trusted hosts", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}

	type hostEntry struct {
		Hostname           string    `json:"hostname"`
		HostKeyFingerprint string    `json:"host_key_fingerprint"`
		CreatedAt          time.Time `json:"created_at"`
	}

	entries := make([]hostEntry, len(hosts))
	for i, h := range hosts {
		entries[i] = hostEntry{
			Hostname:           h.Hostname,
			HostKeyFingerprint: h.HostKeyFingerprint,
			CreatedAt:          h.CreatedAt,
		}
	}

	jsonOK(w, map[string]interface{}{"hosts": entries})
}

// DELETE /api/{fingerprint}/git/trusted-hosts/{host} — remove a trusted host
func (s *Server) handleDeleteTrustedHost(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")
	host := r.PathValue("host")

	if err := s.GitService.DeleteTrustedHost(r.Context(), fp, host); err != nil {
		slog.Error("delete trusted host", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}

	s.audit(r, fp, "git_untrust_host", "host="+host)
	jsonOK(w, map[string]string{"status": "deleted"})
}
