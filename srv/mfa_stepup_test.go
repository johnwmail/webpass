package srv

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/pquerna/otp/totp"

	"github.com/johnwmail/webpass/db/dbgen"
)

// A JWT issued for a deleted account must not become valid again just because
// a new account with the same fingerprint is created (session_version reset).
func TestStaleTokenRejectedAfterDeleteAndReregister(t *testing.T) {
	s := newTestServer(t)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()

	fp := "rereg1"
	const pw = "password1234"
	csrf := getCSRFToken(t, ts)

	resp := doReqWithCSRF(t, ts, "POST", "/api", fmt.Sprintf(`{"password":%q,"public_key":"pk","fingerprint":%q}`, pw, fp), "", csrf)
	expectStatus(t, resp, http.StatusCreated)
	_ = resp.Body.Close()

	resp = doReqWithCSRF(t, ts, "POST", "/api/"+fp+"/login", fmt.Sprintf(`{"password":%q}`, pw), "", csrf)
	expectStatus(t, resp, http.StatusOK)
	oldToken := loginCookie(t, resp)

	resp = doReqWithCSRF(t, ts, "DELETE", "/api/"+fp+"/account", fmt.Sprintf(`{"current_password":%q}`, pw), oldToken, csrf)
	expectStatus(t, resp, http.StatusNoContent)
	_ = resp.Body.Close()

	// Re-create the same fingerprint with a fresh account.
	resp = doReqWithCSRF(t, ts, "POST", "/api", fmt.Sprintf(`{"password":"newpassword1234","public_key":"pk2","fingerprint":%q}`, fp), "", csrf)
	expectStatus(t, resp, http.StatusCreated)
	_ = resp.Body.Close()

	resp = doReq(t, ts, "GET", "/api/"+fp+"/entries", "", oldToken)
	expectStatus(t, resp, http.StatusUnauthorized)
	_ = resp.Body.Close()
}

// Replacing TOTP on an account that already has 2FA enabled must prove the
// existing factor; a stolen session + login password is not enough.
func TestTOTPConfirmRequiresExistingFactor(t *testing.T) {
	ts, token, csrf := newTOTPTestAccount(t, "totpstep1")
	token, _, oldSecret := enableTOTPWithSession(t, ts, "totpstep1", token, csrf)

	newSecret := "KRSXG5CTMVRXEZLUONSWC2LSONSXG5A"
	newCode, err := totp.GenerateCode(newSecret, time.Now())
	if err != nil {
		t.Fatalf("generate new code: %v", err)
	}

	// Missing existing factor.
	body := fmt.Sprintf(`{"secret":%q,"code":%q,"current_password":"password1234"}`, newSecret, newCode)
	resp := doReqWithCSRF(t, ts, "POST", "/api/totpstep1/totp/confirm", body, token, csrf)
	expectStatus(t, resp, http.StatusBadRequest)
	_ = resp.Body.Close()

	// Wrong existing factor.
	oldCode, err := totp.GenerateCode(oldSecret, time.Now())
	if err != nil {
		t.Fatalf("generate old code: %v", err)
	}
	wrongBody := fmt.Sprintf(`{"secret":%q,"code":%q,"current_password":"password1234","current_code":"000000"}`, newSecret, newCode)
	if oldCode == "000000" {
		wrongBody = fmt.Sprintf(`{"secret":%q,"code":%q,"current_password":"password1234","current_code":"111111"}`, newSecret, newCode)
	}
	resp = doReqWithCSRF(t, ts, "POST", "/api/totpstep1/totp/confirm", wrongBody, token, csrf)
	expectStatus(t, resp, http.StatusUnauthorized)
	_ = resp.Body.Close()

	// Existing TOTP code allows the replacement.
	validBody := fmt.Sprintf(`{"secret":%q,"code":%q,"current_password":"password1234","current_code":%q}`, newSecret, newCode, oldCode)
	resp = doReqWithCSRF(t, ts, "POST", "/api/totpstep1/totp/confirm", validBody, token, csrf)
	expectStatus(t, resp, http.StatusOK)
	_ = resp.Body.Close()
}

// Adding a passkey while TOTP is enabled must also prove the existing factor.
func TestWebAuthnRegisterBeginRequiresExistingFactor(t *testing.T) {
	t.Setenv("WEBAUTHN_RP_ID", "localhost")
	t.Setenv("WEBAUTHN_RP_ORIGINS", "http://localhost:18080")
	ts, token, csrf := newTOTPTestAccount(t, "wastepup1")
	token, _, secret := enableTOTPWithSession(t, ts, "wastepup1", token, csrf)

	resp := doReqWithCSRF(t, ts, "POST", "/api/wastepup1/webauthn/register/begin", `{"current_password":"password1234"}`, token, csrf)
	expectStatus(t, resp, http.StatusBadRequest)
	_ = resp.Body.Close()

	code, err := totp.GenerateCode(secret, time.Now())
	if err != nil {
		t.Fatalf("generate totp: %v", err)
	}
	body := fmt.Sprintf(`{"current_password":"password1234","current_code":%q}`, code)
	resp = doReqWithCSRF(t, ts, "POST", "/api/wastepup1/webauthn/register/begin", body, token, csrf)
	expectStatus(t, resp, http.StatusOK)
	_ = resp.Body.Close()
}

// A TOTP code already claimed by /login/2fa must not be replayable to disable 2FA.
func TestTOTPDisableRejectsAlreadyUsedCode(t *testing.T) {
	ts, token, csrf := newTOTPTestAccount(t, "totpreplay1")
	token, _, secret := enableTOTPWithSession(t, ts, "totpreplay1", token, csrf)

	code, err := totp.GenerateCode(secret, time.Now())
	if err != nil {
		t.Fatalf("generate totp: %v", err)
	}
	loginBody := fmt.Sprintf(`{"password":"password1234","totp_code":%q}`, code)
	resp := doReq(t, ts, "POST", "/api/totpreplay1/login/2fa", loginBody, "")
	expectStatus(t, resp, http.StatusOK)
	_ = resp.Body.Close()

	disableBody := fmt.Sprintf(`{"current_password":"password1234","code":%q}`, code)
	resp = doReqWithCSRF(t, ts, "POST", "/api/totpreplay1/totp/disable", disableBody, token, csrf)
	expectStatus(t, resp, http.StatusUnauthorized)
	_ = resp.Body.Close()
}

// All password-checking login endpoints share one per-account/IP budget.
func TestLoginRateLimitSharedAcrossEndpoints(t *testing.T) {
	t.Setenv("RATE_LIMIT_ATTEMPTS", "2")
	t.Setenv("RATE_LIMIT_WINDOW_MINUTES", "1")
	s := newTestServer(t)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()

	const fp = "sharedrl1"
	csrf := getCSRFToken(t, ts)
	resp := doReqWithCSRF(t, ts, "POST", "/api", fmt.Sprintf(`{"password":"password1234","public_key":"pk","fingerprint":%q}`, fp), "", csrf)
	expectStatus(t, resp, http.StatusCreated)
	_ = resp.Body.Close()

	for i := 0; i < 2; i++ {
		resp = doReqWithCSRF(t, ts, "POST", "/api/"+fp+"/login", `{"password":"wrongpassword"}`, "", csrf)
		expectStatus(t, resp, http.StatusUnauthorized)
		_ = resp.Body.Close()
	}

	for _, tc := range []struct {
		path string
		body string
	}{
		{"/api/" + fp + "/login/2fa", `{"password":"wrongpassword","totp_code":"000000"}`},
		{"/api/" + fp + "/login/recovery", `{"password":"wrongpassword","recovery_code":"AAAA-AAAA-AAAA-AAAA"}`},
		{"/api/" + fp + "/login/webauthn/begin", `{"password":"wrongpassword"}`},
	} {
		resp = doReqWithCSRF(t, ts, "POST", tc.path, tc.body, "", csrf)
		expectStatus(t, resp, http.StatusTooManyRequests)
		_ = resp.Body.Close()
	}
}

// The CSRF middleware must not accept the legacy form-field fallback and the
// CSRF cookie must remain host-only and Secure/SameSite=Strict.
func TestCSRFHeaderOnlyAndHostOnlyCookie(t *testing.T) {
	s := newTestServer(t)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()

	csrf := getCSRFToken(t, ts)
	// Form fallback with a matching cookie must be rejected: only the header counts.
	form := url.Values{"csrf_token": {csrf}}.Encode()
	req, err := http.NewRequest("POST", ts.URL+"/api", strings.NewReader(form))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.AddCookie(&http.Cookie{Name: csrfTokenCookie, Value: csrf, Path: "/"})
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("post: %v", err)
	}
	expectStatus(t, resp, http.StatusForbidden)
	_ = resp.Body.Close()

	// GET /api/health issues the CSRF cookie without a Domain attribute.
	resp, err = http.Get(ts.URL + "/api/health")
	if err != nil {
		t.Fatalf("GET health: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()
	for _, c := range resp.Cookies() {
		if c.Name == csrfTokenCookie {
			if c.Domain != "" {
				t.Fatalf("CSRF cookie Domain = %q, want host-only", c.Domain)
			}
			return
		}
	}
	t.Fatal("expected CSRF cookie")
}

func TestMFAReauthTokenBoundToAccountAndSession(t *testing.T) {
	s := newTestServer(t)
	token, _, err := s.createMFAReauthToken("fp1", 42)
	if err != nil {
		t.Fatalf("create token: %v", err)
	}
	if !s.verifyMFAReauthToken(token, "fp1", 42) {
		t.Fatal("valid reauth token rejected")
	}
	if s.verifyMFAReauthToken(token, "fp2", 42) {
		t.Fatal("reauth token accepted for another account")
	}
	if s.verifyMFAReauthToken(token, "fp1", 43) {
		t.Fatal("reauth token accepted for another session version")
	}
}

func TestTOTPConfirmAcceptsPasskeyReauthTokenForPasskeyOnlyAccount(t *testing.T) {
	t.Setenv("RATE_LIMIT_ATTEMPTS", "100")
	s := newTestServer(t)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()

	const fp = "passkeyonly1"
	csrf := getCSRFToken(t, ts)
	resp := doReqWithCSRF(t, ts, "POST", "/api", fmt.Sprintf(`{"password":"password1234","public_key":"pk","fingerprint":%q}`, fp), "", csrf)
	expectStatus(t, resp, http.StatusCreated)
	_ = resp.Body.Close()
	resp = doReqWithCSRF(t, ts, "POST", "/api/"+fp+"/login", `{"password":"password1234"}`, "", csrf)
	expectStatus(t, resp, http.StatusOK)
	token := loginCookie(t, resp)

	// Dummy passkey row is enough to make the account passkey-protected.
	credJSON, _ := json.Marshal(map[string]any{"ID": []byte{1, 2, 3, 4}})
	if err := s.Q.InsertWebAuthnCredential(context.Background(), dbgen.InsertWebAuthnCredentialParams{
		Fingerprint: fp, CredentialID: []byte{1, 2, 3, 4}, CredentialJson: credJSON, Name: "Dummy",
	}); err != nil {
		t.Fatalf("insert credential: %v", err)
	}
	user, err := s.Q.GetUser(context.Background(), fp)
	if err != nil {
		t.Fatalf("get user: %v", err)
	}

	secret := "KRSXG5CTMVRXEZLUONSWC2LSONSXG5A"
	code, err := totp.GenerateCode(secret, time.Now())
	if err != nil {
		t.Fatalf("generate code: %v", err)
	}
	// Without proof the request is rejected.
	body := fmt.Sprintf(`{"secret":%q,"code":%q,"current_password":"password1234"}`, secret, code)
	resp = doReqWithCSRF(t, ts, "POST", "/api/"+fp+"/totp/confirm", body, token, csrf)
	expectStatus(t, resp, http.StatusBadRequest)
	_ = resp.Body.Close()

	reauth, _, err := s.createMFAReauthToken(fp, user.SessionVersion)
	if err != nil {
		t.Fatalf("create reauth token: %v", err)
	}
	body = fmt.Sprintf(`{"secret":%q,"code":%q,"current_password":"password1234","mfa_reauth_token":%q}`, secret, code, reauth)
	resp = doReqWithCSRF(t, ts, "POST", "/api/"+fp+"/totp/confirm", body, token, csrf)
	expectStatus(t, resp, http.StatusOK)
	_ = resp.Body.Close()
}

func TestSensitiveActionsRequireExistingMFA(t *testing.T) {
	ts, token, csrf := newTOTPTestAccount(t, "mfastep2")
	token, _, _ = enableTOTPWithSession(t, ts, "mfastep2", token, csrf)

	resp := doReqWithCSRF(t, ts, "POST", "/api/mfastep2/password", `{"current_password":"password1234","new_password":"newpassword1234"}`, token, csrf)
	expectStatus(t, resp, http.StatusBadRequest)
	_ = resp.Body.Close()

	resp = doReqWithCSRF(t, ts, "DELETE", "/api/mfastep2/account", `{"current_password":"password1234"}`, token, csrf)
	expectStatus(t, resp, http.StatusBadRequest)
	_ = resp.Body.Close()
}

func TestRegistrationModeAndValidateAreNotPublic(t *testing.T) {
	s := newTestServer(t)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()

	resp := doReq(t, ts, "GET", "/api/registration/mode", "", "")
	expectStatus(t, resp, http.StatusNotFound)
	_ = resp.Body.Close()

	resp = doReq(t, ts, "POST", "/api/registration/validate", `{"code":"000000"}`, "")
	expectStatus(t, resp, http.StatusNotFound)
	_ = resp.Body.Close()
}

func TestFrontendOriginSplitSupport(t *testing.T) {
	t.Setenv("FRONTEND_ORIGIN", "https://app.example.com")
	s := newTestServer(t)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()

	get := func(origin string) *http.Response {
		req, err := http.NewRequest("GET", ts.URL+"/api/health", nil)
		if err != nil {
			t.Fatalf("new request: %v", err)
		}
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("request: %v", err)
		}
		return resp
	}

	resp := get("https://app.example.com")
	expectStatus(t, resp, http.StatusOK)
	if got := resp.Header.Get("Access-Control-Allow-Origin"); got != "https://app.example.com" {
		t.Fatalf("allowed origin header = %q", got)
	}
	if got := resp.Header.Get("Access-Control-Allow-Credentials"); got != "true" {
		t.Fatalf("credentials header = %q", got)
	}
	if got := resp.Header.Get("Access-Control-Expose-Headers"); got != csrfTokenHeader {
		t.Fatalf("expose headers = %q", got)
	}
	headerToken := resp.Header.Get(csrfTokenHeader)
	var csrfCookie *http.Cookie
	for _, c := range resp.Cookies() {
		if c.Name == csrfTokenCookie {
			csrfCookie = c
		}
	}
	_ = resp.Body.Close()
	if headerToken == "" || csrfCookie == nil || headerToken != csrfCookie.Value {
		t.Fatalf("CSRF header/cookie mismatch: header=%q cookie=%+v", headerToken, csrfCookie)
	}
	if csrfCookie.SameSite != http.SameSiteNoneMode || !csrfCookie.Secure || csrfCookie.Domain != "" {
		t.Fatalf("CSRF cookie flags = %+v", csrfCookie)
	}

	resp = get("https://evil.example")
	_ = resp.Body.Close()
	if got := resp.Header.Get("Access-Control-Allow-Origin"); got != "" {
		t.Fatalf("unlisted origin allowed: %q", got)
	}

	// Login cookies also use SameSite=None for the split deployment.
	csrf := getCSRFToken(t, ts)
	resp = doReqWithCSRF(t, ts, "POST", "/api", `{"password":"password1234","public_key":"pk","fingerprint":"split1"}`, "", csrf)
	expectStatus(t, resp, http.StatusCreated)
	_ = resp.Body.Close()
	resp = doReqWithCSRF(t, ts, "POST", "/api/split1/login", `{"password":"password1234"}`, "", csrf)
	expectStatus(t, resp, http.StatusOK)
	var authCookie *http.Cookie
	for _, c := range resp.Cookies() {
		if c.Name == "webpass_auth" {
			authCookie = c
		}
	}
	_ = resp.Body.Close()
	if authCookie == nil || authCookie.SameSite != http.SameSiteNoneMode || !authCookie.Secure || !authCookie.HttpOnly || authCookie.Domain != "" {
		t.Fatalf("auth cookie flags = %+v", authCookie)
	}
}

func TestParseFrontendOriginValidation(t *testing.T) {
	for _, raw := range []string{"", "https://app.example.com", "https://app.example.com/", "http://localhost:3000", "https://localhost"} {
		if _, err := parseFrontendOrigin(raw); err != nil {
			t.Fatalf("parseFrontendOrigin(%q) error: %v", raw, err)
		}
	}
	for _, raw := range []string{"http://app.example.com", "https://app.example.com/path", "https://user@app.example.com", "ftp://app.example.com", "not-a-url"} {
		if _, err := parseFrontendOrigin(raw); err == nil {
			t.Fatalf("parseFrontendOrigin(%q) should fail", raw)
		}
	}
}
