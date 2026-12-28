package srv

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestCSRFRequiredForAllStateChangingEndpoints(t *testing.T) {
	s := newTestServer(t)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()

	csrf := getCSRFToken(t, ts)

	// Registration and login require the double-submit token. Without it a
	// cross-site form could log the victim into an attacker-controlled account.
	resp := doReqWithCSRF(t, ts, "POST", "/api",
		`{"password":"password1234","public_key":"pk","fingerprint":"csrf1"}`, "", "")
	expectStatus(t, resp, http.StatusForbidden)
	_ = resp.Body.Close()

	resp = doReqWithCSRF(t, ts, "POST", "/api",
		`{"password":"password1234","public_key":"pk","fingerprint":"csrf1"}`, "", csrf)
	expectStatus(t, resp, http.StatusCreated)
	_ = resp.Body.Close()

	resp = doReqWithCSRF(t, ts, "POST", "/api/csrf1/login",
		`{"password":"password1234"}`, "", "")
	expectStatus(t, resp, http.StatusForbidden)
	_ = resp.Body.Close()

	resp = doReqWithCSRF(t, ts, "POST", "/api/csrf1/login",
		`{"password":"password1234"}`, "", csrf)
	expectStatus(t, resp, http.StatusOK)
	token := loginCookie(t, resp)

	// Logout without CSRF must fail and keep the session cookie valid.
	req, err := http.NewRequest("POST", ts.URL+"/api/logout", nil)
	if err != nil {
		t.Fatalf("new logout request: %v", err)
	}
	req.AddCookie(&http.Cookie{Name: "webpass_auth", Value: token, Path: "/api"})
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("logout request: %v", err)
	}
	expectStatus(t, resp, http.StatusForbidden)
	_ = resp.Body.Close()

	resp = doReq(t, ts, "GET", "/api/csrf1/entries", "", token)
	expectStatus(t, resp, http.StatusOK)
	_ = resp.Body.Close()

	// Logout with CSRF succeeds, clears the auth cookie and rotates the CSRF
	// cookie so the SPA can log in again without reloading.
	resp = doReqWithCSRF(t, ts, "POST", "/api/logout", "", token, csrf)
	expectStatus(t, resp, http.StatusOK)
	cookies := resp.Cookies()
	_ = resp.Body.Close()
	var expiredAuth, rotatedCSRF bool
	for _, c := range cookies {
		switch c.Name {
		case "webpass_auth":
			if c.MaxAge < 0 {
				expiredAuth = true
			}
		case "webpass_csrf":
			if c.Value != "" && c.Value != csrf && c.MaxAge == int(csrfTokenCookieMaxAge.Seconds()) {
				rotatedCSRF = true
			}
		}
	}
	if !expiredAuth {
		t.Fatal("logout should expire the auth cookie")
	}
	if !rotatedCSRF {
		t.Fatal("logout should rotate the CSRF cookie with a 24h lifetime")
	}
}

func TestCSRFCookieLifetime(t *testing.T) {
	s := newTestServer(t)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()

	resp, err := http.Get(ts.URL + "/api/health")
	if err != nil {
		t.Fatalf("GET health: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	for _, c := range resp.Cookies() {
		if c.Name == csrfTokenCookie {
			if c.MaxAge != int((24 * time.Hour).Seconds()) {
				t.Fatalf("CSRF cookie MaxAge = %d, want 86400", c.MaxAge)
			}
			if !c.Secure || c.SameSite != http.SameSiteStrictMode {
				t.Fatalf("CSRF cookie flags = Secure:%v SameSite:%v", c.Secure, c.SameSite)
			}
			return
		}
	}
	t.Fatal("expected a webpass_csrf cookie")
}

func TestParseImportContentArmoredPGP(t *testing.T) {
	raw := []byte("encrypted-bytes")
	encoded := base64.StdEncoding.EncodeToString(raw)
	armored := "-----BEGIN PGP MESSAGE-----\r\n" +
		"Version: WebPass\r\n" +
		"Comment: test\r\n" +
		"\r\n" +
		encoded[:8] + "\r\n" +
		encoded[8:] + "\r\n" +
		"=abcd\r\n" +
		"-----END PGP MESSAGE-----\r\n"

	got, err := parseImportContent(armored)
	if err != nil {
		t.Fatalf("parseImportContent(armored) error: %v", err)
	}
	if !bytes.Equal(got, raw) {
		t.Fatalf("parseImportContent(armored) = %q, want %q", got, raw)
	}

	if _, err := parseImportContent("-----BEGIN PGP MESSAGE-----\n-----END PGP MESSAGE-----\n"); err == nil {
		t.Fatal("expected empty armored content to be rejected")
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
	token := loginCookie(t, resp)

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
	token := loginCookie(t, resp)

	resp = doReqRawWithCSRF(t, ts, "PUT", "/api/big1/entries/a", bytes.Repeat([]byte("x"), maxEntryBytes), token, csrf)
	expectStatus(t, resp, http.StatusNoContent)
	resp = doReqRawWithCSRF(t, ts, "PUT", "/api/big1/entries/b", bytes.Repeat([]byte("x"), maxEntryBytes+1), token, csrf)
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
	token := loginCookie(t, resp)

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
		req.AddCookie(&http.Cookie{Name: "webpass_auth", Value: token, Path: "/api"})
		req.Header.Set("X-CSRF-Token", csrf)
		req.AddCookie(&http.Cookie{Name: "webpass_csrf", Value: csrf, Path: "/"})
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
