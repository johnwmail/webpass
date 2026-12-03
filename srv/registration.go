package srv

import (
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/pquerna/otp"
	"github.com/pquerna/otp/totp"
)

// RegistrationService handles TOTP-based registration code generation and validation.
type RegistrationService struct {
	secret      string
	period      uint
	algorithm   otp.Algorithm
	codeFile    string
	enabled     bool
	lastCode    string
	lastRotated time.Time

	// failures is a global budget of failed code guesses. Per-IP rate limits
	// do not stop a distributed attacker from enumerating the 6-digit code, so
	// once the budget is spent every attempt is rejected until it decays.
	failures *RateLimiter
}

const (
	defaultRegistrationMaxFailures = 30
	registrationFailureWindow      = time.Hour
	registrationFailureKey         = "registration-code"
)

// registrationMaxFailures reads REGISTRATION_MAX_FAILURES (1-1000, default 30)
// failed guesses allowed per hour across all clients.
func registrationMaxFailures() int {
	raw := strings.TrimSpace(os.Getenv("REGISTRATION_MAX_FAILURES"))
	if raw == "" {
		return defaultRegistrationMaxFailures
	}
	if v, err := strconv.Atoi(raw); err == nil && v >= 1 && v <= 1000 {
		return v
	}
	slog.Warn("invalid REGISTRATION_MAX_FAILURES, using default", "value", raw, "default", defaultRegistrationMaxFailures)
	return defaultRegistrationMaxFailures
}

// Locked reports whether the global failed-guess budget is exhausted.
func (rs *RegistrationService) Locked() bool {
	return rs != nil && rs.failures != nil && !rs.failures.IsAllowed(registrationFailureKey)
}

// NewRegistrationService creates a new RegistrationService from environment variables.
func NewRegistrationService() *RegistrationService {
	// Check if registration is enabled
	enabledStr := os.Getenv("REGISTRATION_ENABLED")
	enabled := enabledStr == "true" || enabledStr == "1"

	// Get TOTP secret (empty means open registration when enabled)
	secret := os.Getenv("REGISTRATION_TOTP_SECRET")

	// Get period (default 3600 seconds = 1 hour for testing stability)
	period := uint(3600)
	if periodStr := os.Getenv("REGISTRATION_TOTP_PERIOD"); periodStr != "" {
		if p, err := strconv.Atoi(periodStr); err == nil && p >= 15 && p <= 86400 {
			period = uint(p)
		}
	}

	// Get algorithm (default SHA1 for Google Authenticator compatibility)
	algorithm := otp.AlgorithmSHA1
	if algoStr := os.Getenv("REGISTRATION_TOTP_ALGO"); algoStr != "" {
		switch strings.ToUpper(algoStr) {
		case "SHA256":
			algorithm = otp.AlgorithmSHA256
		case "SHA512":
			algorithm = otp.AlgorithmSHA512
		case "SHA1":
			algorithm = otp.AlgorithmSHA1
		}
	}

	// Get code file path from environment or use default.
	// Prefer /data when it exists and is writable (container/production),
	// otherwise fall back to /tmp (local dev/tests).
	codeFile := os.Getenv("REGISTRATION_CODE_FILE")
	if codeFile == "" {
		codeFile = defaultCodeFile()
	}

	rs := &RegistrationService{
		secret:    secret,
		period:    period,
		algorithm: algorithm,
		codeFile:  codeFile,
		enabled:   enabled,
		failures:  newRateLimiter(registrationMaxFailures(), registrationFailureWindow),
	}

	// Log registration mode
	if enabled {
		if secret == "" {
			slog.Info("registration: open (no TOTP secret configured)")
		} else {
			slog.Info("registration: protected (TOTP code required)",
				"period", period,
				"algorithm", algorithm.String(),
				"code_file", codeFile)
			// Validate the secret up-front so misconfiguration is not silent.
			if _, err := rs.getCurrentCode(); err != nil {
				slog.Error("registration: invalid REGISTRATION_TOTP_SECRET "+
					"(must be valid base32); registration code will NOT be generated",
					"error", err)
			} else {
				// Start code rotation monitoring
				go rs.monitorCodeRotation()
			}
		}
	} else {
		slog.Info("registration: disabled")
	}

	return rs
}

// IsEnabled returns true if registration is enabled.
func (rs *RegistrationService) IsEnabled() bool {
	return rs.enabled
}

// IsProtected returns true if registration requires a TOTP code.
func (rs *RegistrationService) IsProtected() bool {
	return rs.enabled && rs.secret != ""
}

// ValidateCode validates a registration code against the current TOTP.
// Accepts codes from current and previous time window (grace period).
func (rs *RegistrationService) ValidateCode(code string) bool {
	if !rs.IsProtected() {
		return false
	}

	// Validate with grace period (current + previous window)
	// Skew=1 means accept current and previous time window
	valid, _ := totp.ValidateCustom(code, rs.secret, time.Now(), totp.ValidateOpts{
		Period:    rs.period,
		Skew:      1,
		Digits:    otp.DigitsSix,
		Algorithm: rs.algorithm,
	})

	if !valid && rs.failures != nil {
		rs.failures.Allow(registrationFailureKey)
	}
	return valid
}

// getCurrentCode returns the current TOTP code.
func (rs *RegistrationService) getCurrentCode() (string, error) {
	if rs.secret == "" {
		return "", fmt.Errorf("no secret configured")
	}

	code, err := totp.GenerateCodeCustom(rs.secret, time.Now(), totp.ValidateOpts{
		Period:    rs.period,
		Digits:    otp.DigitsSix,
		Algorithm: rs.algorithm,
	})
	if err != nil {
		return "", err
	}

	return code, nil
}

// DefaultCodeFile exposes the default registration code path to deployment
// tooling (used when REGISTRATION_CODE_FILE is unset).
func DefaultCodeFile() string { return defaultCodeFile() }

// defaultCodeFile picks where the registration code is written when
// REGISTRATION_CODE_FILE is not set. Prefer /data when writable (container /
// production), otherwise fall back to /tmp (local dev / tests).
func defaultCodeFile() string {
	if dirWritable("/data") {
		return "/data/registration_code.txt"
	}
	return "/tmp/registration_code.txt"
}

// dirWritable reports whether a file can be created inside dir.
func dirWritable(dir string) bool {
	info, err := os.Stat(dir)
	if err != nil || !info.IsDir() {
		return false
	}
	f, err := os.CreateTemp(dir, ".webpass-write-test-*")
	if err != nil {
		return false
	}
	name := f.Name()
	_ = f.Close()
	_ = os.Remove(name)
	return true
}

// writeCodeFile writes the current code to the configured file.
func (rs *RegistrationService) writeCodeFile(code string) error {
	if dir := filepath.Dir(rs.codeFile); dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0700); err != nil {
			return err
		}
	}

	// O_NOFOLLOW prevents a local attacker from pre-creating a symlink that
	// redirects the write to another file.
	f, err := os.OpenFile(rs.codeFile, os.O_WRONLY|os.O_CREATE|os.O_TRUNC|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return err
	}
	defer func() { _ = f.Close() }()
	_, err = f.WriteString(code)
	return err
}

// monitorCodeRotation monitors for code changes and logs/writes them.
func (rs *RegistrationService) monitorCodeRotation() {
	if !rs.IsProtected() {
		return
	}

	ticker := time.NewTicker(1 * time.Second)
	defer ticker.Stop()

	var errLogged bool
	for range ticker.C {
		code, err := rs.getCurrentCode()
		if err != nil {
			if !errLogged {
				slog.Error("registration: failed to generate code", "error", err)
				errLogged = true
			}
			continue
		}
		errLogged = false

		// Check if code has changed
		if code != rs.lastCode {
			rs.lastCode = code
			rs.lastRotated = time.Now()

			// Calculate time until expiry
			now := time.Now()
			periodStart := now.Unix() / int64(rs.period)
			periodEnd := (periodStart + 1) * int64(rs.period)
			expiresIn := periodEnd - now.Unix()

			// Log the rotation without leaking the code at the default level;
			// administrators read the current code from the configured file.
			slog.Info("registration code rotated", "expires_in", expiresIn, "period", rs.period, "code_file", rs.codeFile)
			slog.Debug("registration code value", "code", code)

			// Write to file
			if err := rs.writeCodeFile(code); err != nil {
				slog.Error("registration: failed to write code file", "error", err)
			} else {
				slog.Debug("registration: code file updated", "path", rs.codeFile)
			}
		}
	}
}
