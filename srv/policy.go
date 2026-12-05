package srv

import (
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/johnwmail/webpass/db/dbgen"
)

const (
	// maxPolicyBytes bounds the stored policy blob (a short OpenPGP cleartext
	// signature over a tiny JSON document).
	maxPolicyBytes = 16 * 1024
	// maxPolicyVersionStep stops a client from burning the version space: a new
	// version may exceed the current one by at most this much.
	maxPolicyVersionStep = 1000

	defaultPolicyRateLimit = 30
	policyRateWindow       = 10 * time.Minute
)

// policyRateLimit reads POLICY_RATE_LIMIT (1-1000, default 30): the number of
// policy updates one account may store per 10 minutes. Publishing is rare, so
// a stolen session must not be able to spam the version or audit log.
func policyRateLimit() int {
	raw := strings.TrimSpace(os.Getenv("POLICY_RATE_LIMIT"))
	if raw == "" {
		return defaultPolicyRateLimit
	}
	if v, err := strconv.Atoi(raw); err == nil && v >= 1 && v <= 1000 {
		return v
	}
	slog.Warn("invalid POLICY_RATE_LIMIT, using default", "value", raw, "default", defaultPolicyRateLimit)
	return defaultPolicyRateLimit
}

// policyLimit bounds policy updates per account. Every request counts,
// successful or not. Wrap it inside requireAuth.
func (s *Server) policyLimit(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !s.policyLimiter.Allow("policy:" + r.PathValue("fingerprint")) {
			http.Error(w, "too many policy updates, please try again later", http.StatusTooManyRequests)
			return
		}
		next(w, r)
	}
}

// GET /api/{fingerprint}/policy
//
// Returns the account-wide policy: an opaque, client-signed blob and its
// version. The server never interprets or verifies it; clients verify the
// signature against the account public key and ignore anything that fails.
// Without a policy it returns {"version":0,"policy":null}.
func (s *Server) handleGetPolicy(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")
	row, err := s.Q.GetAccountPolicy(r.Context(), fp)
	if errors.Is(err, sql.ErrNoRows) {
		jsonOK(w, map[string]any{"version": 0, "policy": nil})
		return
	}
	if err != nil {
		slog.Error("get account policy", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	jsonOK(w, map[string]any{"version": row.Version, "policy": row.Policy})
}

// PUT /api/{fingerprint}/policy
//
// Body: {"version": N, "policy": "<signed blob>"}. The version must be greater
// than the stored one so a policy can never be rolled back through the API.
// The blob is stored as-is; it is signed by the account's private key and
// verified by clients, not by the server (a stolen session can at worst store
// junk that clients reject).
func (s *Server) handlePutPolicy(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")

	r.Body = http.MaxBytesReader(w, r.Body, maxPolicyBytes+1024)
	var body struct {
		Version int64  `json:"version"`
		Policy  string `json:"policy"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			jsonError(w, "policy too large", http.StatusRequestEntityTooLarge)
			return
		}
		jsonError(w, "invalid json", http.StatusBadRequest)
		return
	}
	if body.Version < 1 {
		jsonError(w, "version must be at least 1", http.StatusBadRequest)
		return
	}
	if body.Policy == "" {
		jsonError(w, "policy required", http.StatusBadRequest)
		return
	}
	if len(body.Policy) > maxPolicyBytes {
		jsonError(w, "policy too large", http.StatusRequestEntityTooLarge)
		return
	}
	if !utf8.ValidString(body.Policy) {
		jsonError(w, "policy must be valid UTF-8", http.StatusBadRequest)
		return
	}

	ctx := r.Context()
	var current int64
	switch row, err := s.Q.GetAccountPolicy(ctx, fp); {
	case errors.Is(err, sql.ErrNoRows):
		current = 0
	case err != nil:
		slog.Error("get account policy", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	default:
		current = row.Version
	}
	if body.Version <= current {
		jsonError(w, "policy version must be greater than the current version", http.StatusConflict)
		return
	}
	if body.Version > current+maxPolicyVersionStep {
		jsonError(w, "policy version jumps too far", http.StatusBadRequest)
		return
	}

	changed, err := s.Q.UpsertAccountPolicy(ctx, dbgen.UpsertAccountPolicyParams{
		Fingerprint: fp,
		Version:     body.Version,
		Policy:      body.Policy,
	})
	if err != nil {
		slog.Error("upsert account policy", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	if changed == 0 {
		// Lost a race with a concurrent update to the same or a higher version.
		jsonError(w, "policy version must be greater than the current version", http.StatusConflict)
		return
	}

	// Only the version is logged, never the blob.
	s.audit(r, fp, "policy_updated", fmt.Sprintf("version=%d", body.Version))
	jsonOK(w, map[string]any{"version": body.Version})
}
