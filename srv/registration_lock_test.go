package srv

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/pquerna/otp"
	"github.com/pquerna/otp/totp"
)

const testRegistrationSecret = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP"

// protectedRegistrationServer returns a test server whose registration needs a
// TOTP code and allows maxFailures wrong guesses per hour.
func protectedRegistrationServer(t *testing.T, maxFailures string) (*Server, *httptest.Server) {
	t.Helper()
	s := newTestServer(t)
	t.Setenv("REGISTRATION_ENABLED", "true")
	t.Setenv("REGISTRATION_TOTP_SECRET", testRegistrationSecret)
	t.Setenv("REGISTRATION_MAX_FAILURES", maxFailures)
	t.Setenv("REGISTRATION_CODE_FILE", filepath.Join(t.TempDir(), "code.txt"))
	s.Registration = NewRegistrationService()
	t.Cleanup(func() { s.Registration.failures.Stop() })
	// The per-IP limiter must not be what trips in these tests.
	s.RateLimiter.limit = 1000
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(ts.Close)
	return s, ts
}

func currentRegistrationCode(t *testing.T) string {
	t.Helper()
	code, err := totp.GenerateCodeCustom(testRegistrationSecret, time.Now(), totp.ValidateOpts{
		Period: 3600, Digits: otp.DigitsSix, Algorithm: otp.AlgorithmSHA1,
	})
	if err != nil {
		t.Fatal(err)
	}
	return code
}

func registerWithCode(t *testing.T, ts *httptest.Server, fp, code, csrf string) *http.Response {
	t.Helper()
	body := fmt.Sprintf(`{"password":"password1234","public_key":"pk","fingerprint":%q}`, fp)
	req, err := http.NewRequest("POST", ts.URL+"/api", strings.NewReader(body))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/json")
	if code != "" {
		req.Header.Set("X-Registration-Code", code)
	}
	if csrf != "" {
		req.Header.Set("X-CSRF-Token", csrf)
		req.AddCookie(&http.Cookie{Name: "webpass_csrf", Value: csrf, Path: "/"})
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("register request: %v", err)
	}
	return resp
}

func TestRegistrationMaxFailuresFromEnv(t *testing.T) {
	t.Setenv("REGISTRATION_MAX_FAILURES", "")
	if got := registrationMaxFailures(); got != 30 {
		t.Fatalf("default = %d, want 30", got)
	}
	t.Setenv("REGISTRATION_MAX_FAILURES", "7")
	if got := registrationMaxFailures(); got != 7 {
		t.Fatalf("custom = %d, want 7", got)
	}
	for _, bad := range []string{"0", "-1", "abc", "5000"} {
		t.Setenv("REGISTRATION_MAX_FAILURES", bad)
		if got := registrationMaxFailures(); got != 30 {
			t.Fatalf("%q should fall back to 30, got %d", bad, got)
		}
	}
}

// A distributed attacker (many IPs) must not be able to enumerate the 6-digit
// code: the failed-guess budget is global, not per client.
func TestRegistrationCodeGlobalLockout(t *testing.T) {
	_, ts := protectedRegistrationServer(t, "3")
	csrf := getCSRFToken(t, ts)

	for i := 0; i < 3; i++ {
		resp := registerWithCode(t, ts, fmt.Sprintf("lock%d", i), "000000", csrf)
		expectStatus(t, resp, http.StatusUnauthorized)
		_ = resp.Body.Close()
	}

	// Budget exhausted: even the correct code is refused until it decays.
	resp := registerWithCode(t, ts, "lockok", currentRegistrationCode(t), csrf)
	expectStatus(t, resp, http.StatusTooManyRequests)
	_ = resp.Body.Close()
}

func TestRegistrationValidCodeDoesNotConsumeBudget(t *testing.T) {
	_, ts := protectedRegistrationServer(t, "2")
	csrf := getCSRFToken(t, ts)
	good := currentRegistrationCode(t)
	for i := 0; i < 5; i++ {
		resp := registerWithCode(t, ts, fmt.Sprintf("valid%d", i), good, csrf)
		expectStatus(t, resp, http.StatusCreated)
		_ = resp.Body.Close()
	}
}

// Requests without a code are not guesses and must not burn the budget.
func TestRegistrationMissingCodeDoesNotConsumeBudget(t *testing.T) {
	_, ts := protectedRegistrationServer(t, "2")
	csrf := getCSRFToken(t, ts)
	for i := 0; i < 5; i++ {
		resp := registerWithCode(t, ts, fmt.Sprintf("missing%d", i), "", csrf)
		expectStatus(t, resp, http.StatusUnauthorized)
		_ = resp.Body.Close()
	}
	resp := registerWithCode(t, ts, "missingok", currentRegistrationCode(t), csrf)
	expectStatus(t, resp, http.StatusCreated)
	_ = resp.Body.Close()
}
