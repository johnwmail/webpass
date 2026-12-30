package srv

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/johnwmail/webpass/db/dbgen"
)

const (
	mfaReauthPurpose = "webpass-mfa-reauth"
	mfaReauthTTL     = 5 * time.Minute
)

// newSessionVersion returns a random non-zero session generation. New
// accounts must not start at session_version 0: an old JWT from a deleted
// account with the same fingerprint and sv=0 would otherwise become valid
// again after the fingerprint is re-registered.
func newSessionVersion() (int64, error) {
	var buf [8]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return 0, err
	}
	v := int64(binary.BigEndian.Uint64(buf[:]) & 0x1fffffffffffff)
	if v == 0 {
		v = 1
	}
	return v, nil
}

// accountHasMFA reports whether the account has at least one second factor
// configured (TOTP or one or more passkeys).
func (s *Server) accountHasMFA(ctx context.Context, user dbgen.User) (bool, error) {
	totpEnabled := user.TotpEnabled != nil && *user.TotpEnabled == 1 && user.TotpSecret != nil && *user.TotpSecret != ""
	count, err := s.Q.CountWebAuthnCredentials(ctx, user.Fingerprint)
	if err != nil {
		return false, err
	}
	return totpEnabled || count > 0, nil
}

// requireStepUpMFA enforces proof of an existing second factor before a
// sensitive change when the account already has MFA enabled. It accepts a
// current TOTP/recovery code, or a short-lived token issued after a passkey
// assertion (POST /webauthn/reauth/finish).
func (s *Server) requireStepUpMFA(w http.ResponseWriter, r *http.Request, user dbgen.User, code, reauthToken string) bool {
	required, err := s.accountHasMFA(r.Context(), user)
	if err != nil {
		slog.Error("check account mfa", "fingerprint", user.Fingerprint, "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return false
	}
	if !required {
		return true
	}
	if strings.TrimSpace(code) == "" && strings.TrimSpace(reauthToken) == "" {
		jsonError(w, "existing 2fa verification required", http.StatusBadRequest)
		return false
	}
	valid, err := s.verifyExistingMFA(r.Context(), user, code, reauthToken)
	if err != nil {
		slog.Error("verify existing mfa", "fingerprint", user.Fingerprint, "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return false
	}
	if !valid {
		jsonError(w, "invalid existing 2fa code", http.StatusUnauthorized)
		return false
	}
	return true
}

// verifyExistingMFA checks and consumes either an existing TOTP/recovery code
// or a passkey reauth token. Codes are consumed so they cannot be replayed.
func (s *Server) verifyExistingMFA(ctx context.Context, user dbgen.User, code, reauthToken string) (bool, error) {
	totpEnabled := user.TotpEnabled != nil && *user.TotpEnabled == 1 && user.TotpSecret != nil && *user.TotpSecret != ""
	passkeyCount, err := s.Q.CountWebAuthnCredentials(ctx, user.Fingerprint)
	if err != nil {
		return false, err
	}
	if !totpEnabled && passkeyCount == 0 {
		return true, nil
	}

	token := strings.TrimSpace(reauthToken)
	if token != "" && s.verifyMFAReauthToken(token, user.Fingerprint, user.SessionVersion) {
		return true, nil
	}

	code = strings.TrimSpace(code)
	if code != "" && totpEnabled {
		secret, decErr := s.Secrets.DecryptString(*user.TotpSecret)
		if decErr != nil {
			slog.Error("decrypt totp secret", "fingerprint", user.Fingerprint, "error", decErr)
		} else if step, ok := validateTOTPCode(secret, code, user.LastTotpStep); ok {
			claimed, claimErr := s.Q.ClaimTOTPStep(ctx, dbgen.ClaimTOTPStepParams{
				Step:        step,
				Fingerprint: user.Fingerprint,
			})
			if claimErr != nil {
				return false, claimErr
			}
			if claimed == 1 {
				return true, nil
			}
		}

		codes, listErr := s.Q.ListUnusedRecoveryCodes(ctx, user.Fingerprint)
		if listErr != nil {
			return false, listErr
		}
		target := hashRecoveryCode(code)
		for _, c := range codes {
			if subtle.ConstantTimeCompare([]byte(c.CodeHash), []byte(target)) == 1 {
				rows, markErr := s.Q.MarkRecoveryCodeUsed(ctx, c.ID)
				if markErr != nil {
					return false, markErr
				}
				if rows == 1 {
					return true, nil
				}
				return false, nil
			}
		}
	}

	return false, nil
}

// createMFAReauthToken issues a short-lived proof that the user just completed
// a passkey assertion for step-up verification.
func (s *Server) createMFAReauthToken(fingerprint string, sessionVersion int64) (string, time.Time, error) {
	now := time.Now()
	jti := make([]byte, 16)
	if _, err := rand.Read(jti); err != nil {
		return "", time.Time{}, fmt.Errorf("generate jti: %w", err)
	}
	expires := now.Add(mfaReauthTTL)
	claims := jwt.MapClaims{
		"fp":      fingerprint,
		"sv":      sessionVersion,
		"purpose": mfaReauthPurpose,
		"iss":     tokenIssuer,
		"aud":     tokenAudience,
		"iat":     now.Unix(),
		"nbf":     now.Unix(),
		"exp":     expires.Unix(),
		"jti":     hex.EncodeToString(jti),
	}
	token := jwt.NewWithClaims(jwt.SigningMethodHS256, claims)
	signed, err := token.SignedString(s.JWTKey)
	if err != nil {
		return "", time.Time{}, err
	}
	return signed, expires, nil
}

func (s *Server) verifyMFAReauthToken(tokenStr, fingerprint string, sessionVersion int64) bool {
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
	if err != nil || !token.Valid {
		return false
	}
	claims, ok := token.Claims.(jwt.MapClaims)
	if !ok {
		return false
	}
	if p, _ := claims["purpose"].(string); p != mfaReauthPurpose {
		return false
	}
	if fp, _ := claims["fp"].(string); fp != fingerprint {
		return false
	}
	if sv, ok := claims["sv"].(float64); !ok || int64(sv) != sessionVersion {
		return false
	}
	return true
}
