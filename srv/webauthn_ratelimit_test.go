package srv

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// rateLimitRequest runs one request through a limiter and returns the status.
func rateLimitRequest(t *testing.T, h http.HandlerFunc, path string) int {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, path, nil)
	req.RemoteAddr = "203.0.113.9:4321"
	req.SetPathValue("fingerprint", "fp-test")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec.Code
}

func webauthnPaths() []string {
	return []string{
		"/api/fp-test/login/webauthn/begin",
		"/api/fp-test/login/webauthn/finish",
	}
}

// A successful passkey login is begin + finish. Both requests must be refunded
// from the per-IP budget, otherwise a handful of logins return 429.
func TestWebAuthnSuccessfulLoginsDoNotExhaustTheBudget(t *testing.T) {
	s := &Server{RateLimiter: newRateLimiter(2, time.Minute)}
	defer s.RateLimiter.Stop()

	h := s.rateLimitWithScope("", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
	})

	for i := 0; i < 5; i++ {
		for _, path := range webauthnPaths() {
			if code := rateLimitRequest(t, h, path); code != http.StatusOK {
				t.Fatalf("login %d, %s: status %d, want 200", i+1, path, code)
			}
		}
	}
}

// Failures must still consume the budget: only completed logins are refunded.
func TestWebAuthnFailuresStillConsumeTheBudget(t *testing.T) {
	s := &Server{RateLimiter: newRateLimiter(2, time.Minute)}
	defer s.RateLimiter.Stop()

	h := s.rateLimitWithScope("", func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
	})

	begin := webauthnPaths()[0]
	for i := 0; i < 2; i++ {
		if code := rateLimitRequest(t, h, begin); code != http.StatusUnauthorized {
			t.Fatalf("failure %d: status %d, want 401", i+1, code)
		}
	}
	if code := rateLimitRequest(t, h, begin); code != http.StatusTooManyRequests {
		t.Fatalf("third failure: status %d, want 429", code)
	}
}

// Cancelling the passkey prompt (begin succeeds, finish fails) must not refund
// the begin request.
func TestWebAuthnCancelledLoginIsNotRefunded(t *testing.T) {
	s := &Server{RateLimiter: newRateLimiter(2, time.Minute)}
	defer s.RateLimiter.Stop()

	h := s.rateLimitWithScope("", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/fp-test/login/webauthn/finish" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.WriteHeader(http.StatusOK)
	})

	if code := rateLimitRequest(t, h, webauthnPaths()[0]); code != http.StatusOK {
		t.Fatalf("begin: status %d, want 200", code)
	}
	if code := rateLimitRequest(t, h, webauthnPaths()[1]); code != http.StatusUnauthorized {
		t.Fatalf("finish: status %d, want 401", code)
	}
	// begin + failed finish consumed the two-request budget.
	if code := rateLimitRequest(t, h, webauthnPaths()[0]); code != http.StatusTooManyRequests {
		t.Fatalf("next begin: status %d, want 429", code)
	}
}
