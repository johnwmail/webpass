package srv

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestIsCSRFExempt(t *testing.T) {
	tests := []struct {
		method, path string
		want         bool
	}{
		{"POST", "/api", true},
		{"POST", "/api/logout", true},
		{"POST", "/api/registration/validate", true},
		{"POST", "/api/abc123/login", true},
		{"POST", "/api/abc123/login/2fa", true},
		{"POST", "/api/abc123/login/recovery", true},
		{"POST", "/api/abc123/login/webauthn/begin", true},
		{"POST", "/api/abc123/login/webauthn/finish", true},
		// Entry paths that merely end in a login-like suffix are not exempt.
		{"PUT", "/api/abc123/entries/site/login", false},
		{"POST", "/api/abc123/entries/site/login", false},
		{"DELETE", "/api/abc123/entries/x/login/2fa", false},
		{"POST", "/api/abc123/account/login", false},
		{"DELETE", "/api/abc123/login", false},
		{"POST", "/api/abc123/password", false},
	}
	for _, tt := range tests {
		if got := isCSRFExempt(tt.method, tt.path); got != tt.want {
			t.Errorf("isCSRFExempt(%s %s) = %v, want %v", tt.method, tt.path, got, tt.want)
		}
	}
}

func TestRateLimitIPKey(t *testing.T) {
	tests := map[string]string{
		"203.0.113.7":          "203.0.113.7",
		"2001:db8:1:2:3:4:5:6": "2001:db8:1:2::/64",
		"2001:db8:1:2:ffff::1": "2001:db8:1:2::/64",
		"2001:db8:1:3::1":      "2001:db8:1:3::/64",
		"::ffff:203.0.113.7":   "::ffff:203.0.113.7",
		"not-an-ip":            "not-an-ip",
	}
	for in, want := range tests {
		if got := rateLimitIPKey(in); got != want {
			t.Errorf("rateLimitIPKey(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestRateLimitRejectsInvalidFingerprint(t *testing.T) {
	s := newTestServer(t)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()

	resp := doReq(t, ts, "POST", "/api/"+strings.Repeat("a", 200)+"/login", `{"password":"x"}`, "")
	expectStatus(t, resp, http.StatusBadRequest)
	if n := s.RateLimiter.Remaining("login:ip:127.0.0.1"); n != s.RateLimiter.limit {
		t.Fatalf("invalid fingerprint consumed IP budget: remaining=%d", n)
	}
}

// A stolen session must not allow unlimited guessing of the login password
// through endpoints that re-verify it.
func TestReauthEndpointsAreRateLimited(t *testing.T) {
	s := newTestServer(t)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()
	csrf := getCSRFToken(t, ts)

	resp := doReq(t, ts, "POST", "/api", `{"password":"password1234","public_key":"pk","fingerprint":"reauth1"}`, "")
	expectStatus(t, resp, http.StatusCreated)
	resp = doReq(t, ts, "POST", "/api/reauth1/login", `{"password":"password1234"}`, "")
	expectStatus(t, resp, http.StatusOK)
	var lr map[string]string
	decodeJSON(t, resp, &lr)
	token := lr["token"]

	// Successful re-verification is refunded.
	resp = doReqWithCSRF(t, ts, "POST", "/api/reauth1/totp/setup", `{"current_password":"password1234"}`, token, csrf)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("totp setup: expected 200, got %d", resp.StatusCode)
	}
	if n := s.RateLimiter.Remaining("reauth:fp:reauth1"); n != s.RateLimiter.limit {
		t.Fatalf("successful reauth consumed budget: remaining=%d", n)
	}

	for i := 0; i < s.RateLimiter.limit; i++ {
		resp = doReqWithCSRF(t, ts, "DELETE", "/api/reauth1/account", `{"current_password":"wrong-password"}`, token, csrf)
		_ = resp.Body.Close()
		if resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode < 400 {
			t.Fatalf("attempt %d: unexpected status %d", i+1, resp.StatusCode)
		}
	}

	// The budget is shared across all reauth endpoints.
	resp = doReqWithCSRF(t, ts, "POST", "/api/reauth1/password", `{"current_password":"wrong-password","new_password":"another-password-1234"}`, token, csrf)
	expectStatus(t, resp, http.StatusTooManyRequests)

	// Login has its own budget and is unaffected.
	resp = doReq(t, ts, "POST", "/api/reauth1/login", `{"password":"password1234"}`, "")
	expectStatus(t, resp, http.StatusOK)
}

func TestPutEntryRejectsOversizedBody(t *testing.T) {
	s := newTestServer(t)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()
	csrf := getCSRFToken(t, ts)

	resp := doReq(t, ts, "POST", "/api", `{"password":"password1234","public_key":"pk","fingerprint":"big1"}`, "")
	expectStatus(t, resp, http.StatusCreated)
	resp = doReq(t, ts, "POST", "/api/big1/login", `{"password":"password1234"}`, "")
	expectStatus(t, resp, http.StatusOK)
	var lr map[string]string
	decodeJSON(t, resp, &lr)

	resp = doReqRawWithCSRF(t, ts, "PUT", "/api/big1/entries/a", bytes.Repeat([]byte("x"), maxEntryBytes), lr["token"], csrf)
	expectStatus(t, resp, http.StatusNoContent)
	resp = doReqRawWithCSRF(t, ts, "PUT", "/api/big1/entries/b", bytes.Repeat([]byte("x"), maxEntryBytes+1), lr["token"], csrf)
	expectStatus(t, resp, http.StatusRequestEntityTooLarge)
}

func TestImportTarGzLimits(t *testing.T) {
	s := newTestServer(t)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()
	csrf := getCSRFToken(t, ts)

	resp := doReq(t, ts, "POST", "/api", `{"password":"password1234","public_key":"pk","fingerprint":"tar1"}`, "")
	expectStatus(t, resp, http.StatusCreated)
	resp = doReq(t, ts, "POST", "/api/tar1/login", `{"password":"password1234"}`, "")
	expectStatus(t, resp, http.StatusOK)
	var lr map[string]string
	decodeJSON(t, resp, &lr)
	token := lr["token"]

	buildTarGz := func(t *testing.T, write func(tw *tar.Writer)) []byte {
		t.Helper()
		var buf bytes.Buffer
		gw := gzip.NewWriter(&buf)
		tw := tar.NewWriter(gw)
		write(tw)
		if err := tw.Close(); err != nil {
			t.Fatal(err)
		}
		if err := gw.Close(); err != nil {
			t.Fatal(err)
		}
		return buf.Bytes()
	}
	importTarGz := func(body []byte) *http.Response {
		req, err := http.NewRequest("POST", ts.URL+"/api/tar1/import", bytes.NewReader(body))
		if err != nil {
			t.Fatal(err)
		}
		req.Header.Set("Content-Type", "application/gzip")
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("X-CSRF-Token", csrf)
		req.AddCookie(&http.Cookie{Name: "webpass_csrf", Value: csrf, Path: "/api"})
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		return resp
	}

	t.Run("oversized entry is rejected, not truncated", func(t *testing.T) {
		body := buildTarGz(t, func(tw *tar.Writer) {
			data := bytes.Repeat([]byte("x"), maxEntryBytes+1)
			_ = tw.WriteHeader(&tar.Header{Name: "big.gpg", Mode: 0o600, Size: int64(len(data)), Typeflag: tar.TypeReg})
			_, _ = tw.Write(data)
		})
		expectStatus(t, importTarGz(body), http.StatusRequestEntityTooLarge)
	})

	t.Run("skipped entries count toward the decompressed limit", func(t *testing.T) {
		body := buildTarGz(t, func(tw *tar.Writer) {
			chunk := make([]byte, 1<<20)
			const size = maxTarStreamBytes + 1<<20
			// Invalid path: skipped without being read by the handler.
			_ = tw.WriteHeader(&tar.Header{Name: "../skipped", Mode: 0o600, Size: size, Typeflag: tar.TypeReg})
			for written := int64(0); written < size; written += int64(len(chunk)) {
				_, _ = tw.Write(chunk)
			}
		})
		expectStatus(t, importTarGz(body), http.StatusRequestEntityTooLarge)
	})
}
