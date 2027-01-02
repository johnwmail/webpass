package srv

import (
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"golang.org/x/crypto/bcrypt"

	"github.com/johnwmail/webpass/db/dbgen"
)

const (
	maxEmailLength            = 254
	maxAccountLabelLength     = 1024
	maxEncryptedPrivateKeyLen = 256 << 10 // 256 KiB armored/sealed key
	maxWrappedDekLen          = 16 << 10  // 16 KiB wrapped DEK blob

	// Bounds for the server-side account settings mirror. These are UI flags;
	// the signed account policy is still verified by the client.
	maxPolicyVersionValue = 1 << 30
)

var (
	// Pragmatic email check: a non-empty local part, one '@', and a dotted
	// domain with no whitespace or control characters. The address is not used
	// to send mail; it is the human login identifier bound to the PGP key.
	emailPattern      = regexp.MustCompile(`^[A-Za-z0-9.!#$%&'*+/=?^_` + "`" + `{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$`)
	armoredPrivateKey = regexp.MustCompile(`(?s)^-----BEGIN PGP PRIVATE KEY BLOCK-----.*-----END PGP PRIVATE KEY BLOCK-----\s*$`)
)

// normalizeEmail trims and lower-cases a login email and validates its shape.
func normalizeEmail(raw string) (string, error) {
	email := strings.ToLower(strings.TrimSpace(raw))
	if email == "" {
		return "", fmt.Errorf("email is required")
	}
	if len(email) > maxEmailLength || !utf8.ValidString(email) || !emailPattern.MatchString(email) {
		return "", fmt.Errorf("invalid email address")
	}
	return email, nil
}

// validateWrappedPrivateKey checks that the blob looks like an armored
// passphrase-protected PGP private key. The server cannot check the passphrase
// and must never receive it; it only enforces shape and size limits.
func validateWrappedPrivateKey(raw string) error {
	if raw == "" {
		return fmt.Errorf("encrypted_private_key is required")
	}
	if len(raw) > maxEncryptedPrivateKeyLen {
		return fmt.Errorf("encrypted_private_key is too large")
	}
	if !utf8.ValidString(raw) {
		return fmt.Errorf("encrypted_private_key must be valid UTF-8")
	}
	if armoredPrivateKey.MatchString(raw) {
		return nil
	}
	// LUKS-like mode: the PGP-passphrase-protected armored key is sealed with
	// the account DEK and encoded as "WPD1:<base64>".
	if strings.HasPrefix(raw, "WPD1:") {
		blob, err := base64.StdEncoding.DecodeString(strings.TrimSpace(strings.TrimPrefix(raw, "WPD1:")))
		if err != nil || len(blob) < 4+12+16 || string(blob[:4]) != "WPD1" {
			return fmt.Errorf("encrypted_private_key is not a valid sealed key")
		}
		return nil
	}
	return fmt.Errorf("encrypted_private_key must be an armored or sealed PGP private key")
}

// validateWrappedDek validates the client-wrapped account DEK blob. The server
// cannot decrypt it; it only checks shape/size and the KDF parameters.
func validateWrappedDek(raw string) error {
	if raw == "" {
		return fmt.Errorf("wrapped_dek is required")
	}
	if len(raw) > maxWrappedDekLen || !utf8.ValidString(raw) {
		return fmt.Errorf("invalid wrapped_dek")
	}
	var blob struct {
		Version    int    `json:"v"`
		KDF        string `json:"kdf"`
		Iterations int    `json:"iterations"`
		Salt       string `json:"salt"`
		IV         string `json:"iv"`
		Ciphertext string `json:"ciphertext"`
	}
	if err := json.Unmarshal([]byte(raw), &blob); err != nil {
		return fmt.Errorf("invalid wrapped_dek")
	}
	if blob.Version != 1 || blob.KDF != "pbkdf2-sha256" || blob.Iterations < 100000 || blob.Iterations > 10_000_000 {
		return fmt.Errorf("unsupported wrapped_dek parameters")
	}
	salt, err1 := base64.StdEncoding.DecodeString(blob.Salt)
	iv, err2 := base64.StdEncoding.DecodeString(blob.IV)
	ct, err3 := base64.StdEncoding.DecodeString(blob.Ciphertext)
	if err1 != nil || err2 != nil || err3 != nil || len(salt) < 16 || len(iv) != 12 || len(ct) < 32 {
		return fmt.Errorf("invalid wrapped_dek payload")
	}
	return nil
}

// validateAccountLabel normalizes the optional account name. The account
// name is also a case-insensitive unique login ID (stored in users.label), so
// '@' is reserved for email login IDs.
func validateAccountLabel(raw string) (string, error) {
	label := strings.TrimSpace(raw)
	if len(label) > maxAccountLabelLength {
		return "", fmt.Errorf("account name is too long")
	}
	if !utf8.ValidString(label) {
		return "", fmt.Errorf("account name must be valid UTF-8")
	}
	if strings.Contains(label, "@") {
		return "", fmt.Errorf("account name must not contain @")
	}
	for _, r := range label {
		if r < 0x20 || r == 0x7f {
			return "", fmt.Errorf("account name contains control characters")
		}
	}
	return label, nil
}

func boolInt(b bool) int64 {
	if b {
		return 1
	}
	return 0
}

func accountResponse(user dbgen.User) map[string]any {
	return map[string]any{
		"fingerprint":           user.Fingerprint,
		"email":                 user.Email,
		"public_key":            user.PublicKey,
		"encrypted_private_key": user.EncryptedPrivateKey,
		"wrapped_dek":           user.WrappedDek,
		"label":                 user.Label,
		"sign_entries":          user.SignEntries != 0,
		"strict_signing":        user.StrictSigning != 0,
		"policy_version":        user.PolicyVersion,
		"policy_strict":         user.PolicyStrict != 0,
	}
}

// authenticateSession verifies the auth cookie and session limits for routes
// that are not scoped by a fingerprint path (GET /api/session).
func (s *Server) authenticateSession(w http.ResponseWriter, r *http.Request) (dbgen.User, bool) {
	fp, sv, err := s.verifyToken(r)
	if err != nil {
		jsonError(w, "unauthorized", http.StatusUnauthorized)
		return dbgen.User{}, false
	}
	if err := s.checkSessionLimits(r.Context(), fp, sv); err != nil {
		slog.Warn("session limit check failed", "fingerprint", fp, "error", err)
		jsonError(w, err.Error(), http.StatusUnauthorized)
		return dbgen.User{}, false
	}
	if err := s.Q.UpdateLastActivity(r.Context(), fp); err != nil {
		slog.Error("update last activity", "error", err)
	}
	user, err := s.Q.GetUser(r.Context(), fp)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			jsonError(w, "unauthorized", http.StatusUnauthorized)
			return dbgen.User{}, false
		}
		slog.Error("load session user", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return dbgen.User{}, false
	}
	return user, true
}

// GET /api/session — restore the logged-in account from the session cookie.
//
// The browser stores no account data locally. After a page reload this returns
// the public key, wrapped private key and account settings into memory only.
func (s *Server) handleSession(w http.ResponseWriter, r *http.Request) {
	user, ok := s.authenticateSession(w, r)
	if !ok {
		return
	}
	resp := accountResponse(user)
	expires := time.Now().Add(s.hardLimit).Unix()
	if user.LoginTime != nil {
		expires = user.LoginTime.Add(s.hardLimit).Unix()
	}
	resp["expires_at"] = expires
	jsonOK(w, resp)
}

// GET /api/{fingerprint}/key — fetch the wrapped private key (also included
// in GET /api/session).
func (s *Server) handleGetKey(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")
	user, err := s.Q.GetUser(r.Context(), fp)
	if err != nil {
		jsonError(w, "not found", http.StatusNotFound)
		return
	}
	jsonOK(w, map[string]any{"encrypted_private_key": user.EncryptedPrivateKey})
}

// PUT /api/{fingerprint}/key — replace the wrapped private key (PGP
// passphrase change or legacy key protection upgrade).
func (s *Server) handlePutKey(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")
	r.Body = http.MaxBytesReader(w, r.Body, maxEncryptedPrivateKeyLen+1024)
	var body struct {
		EncryptedPrivateKey string `json:"encrypted_private_key"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			jsonError(w, "encrypted_private_key is too large", http.StatusRequestEntityTooLarge)
			return
		}
		jsonError(w, "invalid json", http.StatusBadRequest)
		return
	}
	if err := validateWrappedPrivateKey(body.EncryptedPrivateKey); err != nil {
		jsonError(w, err.Error(), http.StatusBadRequest)
		return
	}
	if err := s.Q.UpdateUserPrivateKey(r.Context(), dbgen.UpdateUserPrivateKeyParams{
		EncryptedPrivateKey: body.EncryptedPrivateKey,
		Fingerprint:         fp,
	}); err != nil {
		slog.Error("update private key", "fingerprint", fp, "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	s.audit(r, fp, "key_updated", "")
	jsonOK(w, map[string]string{"status": "updated"})
}

// PUT /api/{fingerprint}/dek — replace the login-password-wrapped DEK
// (used when the login password changes).
func (s *Server) handlePutDek(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")
	r.Body = http.MaxBytesReader(w, r.Body, maxWrappedDekLen+1024)
	var body struct {
		WrappedDek string `json:"wrapped_dek"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			jsonError(w, "wrapped_dek is too large", http.StatusRequestEntityTooLarge)
			return
		}
		jsonError(w, "invalid json", http.StatusBadRequest)
		return
	}
	if err := validateWrappedDek(body.WrappedDek); err != nil {
		jsonError(w, err.Error(), http.StatusBadRequest)
		return
	}
	if err := s.Q.UpdateUserWrappedDek(r.Context(), dbgen.UpdateUserWrappedDekParams{
		WrappedDek:  body.WrappedDek,
		Fingerprint: fp,
	}); err != nil {
		slog.Error("update wrapped dek", "fingerprint", fp, "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	s.audit(r, fp, "dek_updated", "")
	jsonOK(w, map[string]string{"status": "updated"})
}

// PUT /api/{fingerprint}/settings — persist account settings (label and
// entry-signing flags) so they can be restored into memory by /api/session.
func (s *Server) handlePutSettings(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")
	var body struct {
		Label         *string `json:"label"`
		SignEntries   *bool   `json:"sign_entries"`
		StrictSigning *bool   `json:"strict_signing"`
		PolicyVersion *int64  `json:"policy_version"`
		PolicyStrict  *bool   `json:"policy_strict"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		jsonError(w, "invalid json", http.StatusBadRequest)
		return
	}
	user, err := s.Q.GetUser(r.Context(), fp)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			jsonError(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		slog.Error("load user for settings", "fingerprint", fp, "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}

	label := user.Label
	if body.Label != nil {
		label, err = validateAccountLabel(*body.Label)
		if err != nil {
			jsonError(w, err.Error(), http.StatusBadRequest)
			return
		}
		if label != "" {
			other, lookupErr := s.Q.GetUserByLabel(r.Context(), label)
			if lookupErr == nil && other.Fingerprint != fp {
				jsonError(w, "account name already exists", http.StatusConflict)
				return
			}
			if lookupErr != nil && !errors.Is(lookupErr, sql.ErrNoRows) {
				slog.Error("lookup account name", "fingerprint", fp, "error", lookupErr)
				jsonError(w, "internal error", http.StatusInternalServerError)
				return
			}
		}
	}
	signEntries := user.SignEntries != 0
	if body.SignEntries != nil {
		signEntries = *body.SignEntries
	}
	strictSigning := user.StrictSigning != 0
	if body.StrictSigning != nil {
		strictSigning = *body.StrictSigning
	}
	if strictSigning && !signEntries {
		// Strict mode needs signing or the account locks itself out.
		signEntries = true
	}
	policyVersion := user.PolicyVersion
	if body.PolicyVersion != nil {
		v := *body.PolicyVersion
		if v < 0 || v > maxPolicyVersionValue {
			jsonError(w, "invalid policy_version", http.StatusBadRequest)
			return
		}
		if v < user.PolicyVersion {
			jsonError(w, "policy_version cannot decrease", http.StatusConflict)
			return
		}
		if v > user.PolicyVersion {
			// A settings mirror may not claim a newer policy version than
			// the one the client actually published.
			currentPolicyVersion := int64(0)
			if row, err := s.Q.GetAccountPolicy(r.Context(), fp); err == nil {
				currentPolicyVersion = row.Version
			} else if !errors.Is(err, sql.ErrNoRows) {
				slog.Error("get account policy for settings", "fingerprint", fp, "error", err)
				jsonError(w, "internal error", http.StatusInternalServerError)
				return
			}
			if v > currentPolicyVersion {
				jsonError(w, "policy_version exceeds the stored policy", http.StatusConflict)
				return
			}
		}
		policyVersion = v
	}
	policyStrict := user.PolicyStrict != 0
	if body.PolicyStrict != nil {
		policyStrict = *body.PolicyStrict
	}

	if err := s.Q.UpdateUserSettings(r.Context(), dbgen.UpdateUserSettingsParams{
		Label:         label,
		SignEntries:   boolInt(signEntries),
		StrictSigning: boolInt(strictSigning),
		PolicyVersion: policyVersion,
		PolicyStrict:  boolInt(policyStrict),
		Fingerprint:   fp,
	}); err != nil {
		if strings.Contains(err.Error(), "idx_users_label_lower") {
			jsonError(w, "account name already exists", http.StatusConflict)
			return
		}
		slog.Error("update user settings", "fingerprint", fp, "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	user.Label = label
	user.SignEntries = boolInt(signEntries)
	user.StrictSigning = boolInt(strictSigning)
	user.PolicyVersion = policyVersion
	user.PolicyStrict = boolInt(policyStrict)
	jsonOK(w, accountResponse(user))
}

// lookupUserForLogin resolves a login identifier:
//   - a value containing '@' is the account email
//   - an existing fingerprint remains accepted for legacy/API clients
//   - otherwise an optional unique account name (users.label) is matched
//     case-insensitively
func (s *Server) lookupUserForLogin(r *http.Request, identifier string) (dbgen.User, error) {
	raw := strings.TrimSpace(identifier)
	if raw == "" {
		return dbgen.User{}, sql.ErrNoRows
	}
	if strings.Contains(raw, "@") {
		email, err := normalizeEmail(raw)
		if err != nil {
			return dbgen.User{}, sql.ErrNoRows
		}
		return s.Q.GetUserByEmail(r.Context(), email)
	}
	// Legacy accounts created before email login IDs still have email = '';
	// allow their fingerprint as a fallback identifier.
	if err := validateFingerprint(raw); err == nil {
		user, err := s.Q.GetUser(r.Context(), raw)
		if err == nil {
			return user, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return dbgen.User{}, err
		}
	}
	return s.Q.GetUserByLabel(r.Context(), raw)
}

// POST /api/login — login with the email or account name and password.
//
// Fingerprint stays the key identity used by all /api/{fingerprint}/...
// routes; this endpoint resolves email/account name -> fingerprint and returns
// it (plus whether a second factor is required) after verifying the password.
func (s *Server) handleLoginByIdentifier(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Email    string `json:"email"`
		Password string `json:"password"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		jsonError(w, "invalid json", http.StatusBadRequest)
		return
	}
	if strings.TrimSpace(body.Email) == "" || body.Password == "" {
		jsonError(w, "email/account name and password required", http.StatusBadRequest)
		return
	}

	// Per-account failure budget keyed by a hash of the identifier, so
	// distributed guessing against one email is bounded too. The per-IP
	// budget is enforced by rateLimitMiddleware.
	emailKey := "login:email:" + shortHash(normalizeIdentifierForAudit(body.Email))
	if !s.RateLimiter.Allow(emailKey) {
		http.Error(w, "too many attempts, please try again later", http.StatusTooManyRequests)
		return
	}

	user, err := s.lookupUserForLogin(r, body.Email)
	if err != nil {
		_ = bcrypt.CompareHashAndPassword(s.dummyHash, []byte(body.Password))
		s.audit(r, "", "login_failed", "unknown_account")
		jsonError(w, "invalid credentials", http.StatusUnauthorized)
		return
	}

	if err := bcrypt.CompareHashAndPassword([]byte(user.PasswordHash), []byte(body.Password)); err != nil {
		s.audit(r, user.Fingerprint, "login_failed", "invalid_credentials")
		jsonError(w, "invalid credentials", http.StatusUnauthorized)
		return
	}
	// The password was correct: clear the per-identifier password-guess budget
	// (2FA attempts are bounded separately on the /login/2fa endpoints).
	s.RateLimiter.Reset(emailKey)

	fp := user.Fingerprint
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
			"fingerprint":  fp,
		})
		return
	}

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
	s.setAuthCookie(w, r, token)
	jsonOK(w, map[string]any{
		"fingerprint": fp,
		"email":       user.Email,
		"expires_at":  time.Now().Add(s.hardLimit).Unix(),
	})
}

// shortHash returns a stable hash identifier for rate-limit keys without
// retaining the raw email address in the limiter map.
func shortHash(v string) string {
	sum := sha256.Sum256([]byte("login:" + strings.ToLower(strings.TrimSpace(v))))
	return fmt.Sprintf("%x", sum[:16])
}

func normalizeIdentifierForAudit(v string) string {
	return strings.ToLower(strings.TrimSpace(v))
}
