package srv

import (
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

	validate := func(code string) *http.Response {
		return doReq(t, ts, "POST", "/api/registration/validate", `{"code":"`+code+`"}`, "")
	}
	for i := 0; i < 3; i++ {
		expectStatus(t, validate("000000"), http.StatusUnauthorized)
	}

	// Budget exhausted: even the correct code is refused until it decays.
	expectStatus(t, validate(currentRegistrationCode(t)), http.StatusTooManyRequests)

	// Registration is locked as well.
	csrf := getCSRFToken(t, ts)
	req, err := http.NewRequest("POST", ts.URL+"/api",
		strings.NewReader(`{"password":"password1234","public_key":"pk","fingerprint":"lock1"}`))
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Registration-Code", currentRegistrationCode(t))
	req.Header.Set("X-CSRF-Token", csrf)
	req.AddCookie(&http.Cookie{Name: "webpass_csrf", Value: csrf, Path: "/"})
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	expectStatus(t, resp, http.StatusTooManyRequests)
}

func TestRegistrationValidCodeDoesNotConsumeBudget(t *testing.T) {
	_, ts := protectedRegistrationServer(t, "2")
	good := currentRegistrationCode(t)
	for i := 0; i < 5; i++ {
		resp := doReq(t, ts, "POST", "/api/registration/validate", `{"code":"`+good+`"}`, "")
		expectStatus(t, resp, http.StatusOK)
	}
}

// Requests without a code are not guesses and must not burn the budget.
func TestRegistrationMissingCodeDoesNotConsumeBudget(t *testing.T) {
	_, ts := protectedRegistrationServer(t, "2")
	for i := 0; i < 5; i++ {
		resp := doReq(t, ts, "POST", "/api/registration/validate", `{"code":""}`, "")
		expectStatus(t, resp, http.StatusUnauthorized)
	}
	expectStatus(t, doReq(t, ts, "POST", "/api/registration/validate",
		`{"code":"`+currentRegistrationCode(t)+`"}`, ""), http.StatusOK)
}
