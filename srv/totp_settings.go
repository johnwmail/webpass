package srv

import (
	"crypto/subtle"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"

	"github.com/johnwmail/webpass/db/dbgen"
	"golang.org/x/crypto/bcrypt"
)

// GET /api/{fingerprint}/totp/status
//
// Reports whether 2FA is enabled for the account. The Settings UI needs this
// because the login response is the only other place that exposes the flag.
func (s *Server) handleTOTPStatus(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")

	user, err := s.Q.GetUser(r.Context(), fp)
	if err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			jsonError(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		slog.Error("get user", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}

	enabled := user.TotpEnabled != nil && *user.TotpEnabled == 1
	jsonOK(w, map[string]bool{"enabled": enabled})
}

// POST /api/{fingerprint}/totp/disable
//
// Disables 2FA after re-authenticating with the login password and either a
// current authenticator code or an unused recovery code. The stored secret and
// all recovery codes are cleared. Existing sessions stay valid: they already
// passed whatever second factor was required when they were created.
func (s *Server) handleTOTPDisable(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")

	var body struct {
		CurrentPassword string `json:"current_password"`
		Code            string `json:"code"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		jsonError(w, "invalid json", http.StatusBadRequest)
		return
	}
	if body.CurrentPassword == "" || body.Code == "" {
		jsonError(w, "current_password and code required", http.StatusBadRequest)
		return
	}

	user, err := s.Q.GetUser(r.Context(), fp)
	if err != nil {
		_ = bcrypt.CompareHashAndPassword(s.dummyHash, []byte(body.CurrentPassword))
		s.audit(r, fp, "totp_disable_failed", "invalid_credentials")
		jsonError(w, "invalid current password", http.StatusUnauthorized)
		return
	}
	if err := bcrypt.CompareHashAndPassword([]byte(user.PasswordHash), []byte(body.CurrentPassword)); err != nil {
		s.audit(r, fp, "totp_disable_failed", "invalid_credentials")
		jsonError(w, "invalid current password", http.StatusUnauthorized)
		return
	}
	if user.TotpEnabled == nil || *user.TotpEnabled != 1 || user.TotpSecret == nil || *user.TotpSecret == "" {
		jsonError(w, "2FA is not enabled", http.StatusBadRequest)
		return
	}

	// Accept an unused current authenticator code, or an unused recovery code so
	// a user who lost the authenticator can still turn 2FA off after logging in
	// with a recovery code. Consume whichever code is accepted so an already
	// used code (for example one just accepted by /login/2fa) cannot be replayed.
	valid := false
	if secret, decErr := s.Secrets.DecryptString(*user.TotpSecret); decErr == nil {
		if step, ok := validateTOTPCode(secret, body.Code, user.LastTotpStep); ok {
			claimed, claimErr := s.Q.ClaimTOTPStep(r.Context(), dbgen.ClaimTOTPStepParams{
				Step:        step,
				Fingerprint: fp,
			})
			if claimErr != nil {
				slog.Error("claim totp step", "fingerprint", fp, "error", claimErr)
				jsonError(w, "internal error", http.StatusInternalServerError)
				return
			}
			if claimed == 1 {
				valid = true
			}
		}
	} else {
		slog.Error("decrypt totp secret", "fingerprint", fp, "error", decErr)
	}
	if !valid {
		codes, listErr := s.Q.ListUnusedRecoveryCodes(r.Context(), fp)
		if listErr != nil {
			slog.Error("list recovery codes", "error", listErr)
		} else {
			target := hashRecoveryCode(body.Code)
			for _, c := range codes {
				if subtle.ConstantTimeCompare([]byte(c.CodeHash), []byte(target)) == 1 {
					rows, markErr := s.Q.MarkRecoveryCodeUsed(r.Context(), c.ID)
					if markErr != nil {
						slog.Error("mark recovery code used", "fingerprint", fp, "error", markErr)
						jsonError(w, "internal error", http.StatusInternalServerError)
						return
					}
					if rows == 1 {
						valid = true
					}
					break
				}
			}
		}
	}
	if !valid {
		s.audit(r, fp, "totp_disable_failed", "invalid_code")
		jsonError(w, "invalid 2fa code", http.StatusUnauthorized)
		return
	}

	disabled := int64(0)
	tx, err := s.DB.BeginTx(r.Context(), nil)
	if err != nil {
		slog.Error("begin totp disable transaction", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	qtx := s.Q.WithTx(tx)
	if err := qtx.UpdateUserTOTP(r.Context(), dbgen.UpdateUserTOTPParams{
		TotpSecret:   nil,
		TotpEnabled:  &disabled,
		LastTotpStep: 0,
		Fingerprint:  fp,
	}); err != nil {
		_ = tx.Rollback()
		slog.Error("disable totp", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	// Recovery codes are useless without 2FA; drop them so they cannot be
	// mistaken for a remaining second factor.
	if err := qtx.DeleteRecoveryCodes(r.Context(), fp); err != nil {
		_ = tx.Rollback()
		slog.Error("delete recovery codes", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}
	if err := tx.Commit(); err != nil {
		slog.Error("commit totp disable", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}

	s.audit(r, fp, "totp_disabled", "")
	jsonOK(w, map[string]bool{"enabled": false})
}
