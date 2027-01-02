package srv

import (
	"encoding/base64"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/pquerna/otp/totp"
)

const testWrappedKey = "-----BEGIN PGP PRIVATE KEY BLOCK-----\n\ntest-wrapped-key\n-----END PGP PRIVATE KEY BLOCK-----\n"

func registerWithEmail(t *testing.T, ts *httptest.Server, csrf, fp, email, password string) *http.Response {
	t.Helper()
	body := fmt.Sprintf(`{"password":%q,"public_key":"pk-%s","fingerprint":%q,"email":%q,"encrypted_private_key":%q}`,
		password, fp, fp, email, testWrappedKey)
	return doReqWithCSRF(t, ts, "POST", "/api", body, "", csrf)
}

func TestAccountIdentityEmailLoginAndSession(t *testing.T) {
	s := newTestServer(t)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()
	csrf := getCSRFToken(t, ts)

	fp := "EMAILFP1"
	resp := registerWithEmail(t, ts, csrf, fp, "User@Example.com", "password1234")
	expectStatus(t, resp, http.StatusCreated)
	var created map[string]string
	decodeJSON(t, resp, &created)
	if created["fingerprint"] != fp {
		t.Fatalf("created fingerprint = %q, want %q", created["fingerprint"], fp)
	}

	// Login ID is the lower-cased email; the fingerprint remains the key identity.
	resp = doReqWithCSRF(t, ts, "POST", "/api/login",
		`{"email":"user@example.com","password":"password1234"}`, "", csrf)
	expectStatus(t, resp, http.StatusOK)
	var login map[string]any
	decodeJSON(t, resp, &login)
	if login["fingerprint"] != fp {
		t.Fatalf("email login fingerprint = %v, want %s", login["fingerprint"], fp)
	}
	if login["email"] != "user@example.com" {
		t.Fatalf("email login email = %v, want user@example.com", login["email"])
	}
	if _, ok := login["expires_at"].(float64); !ok {
		t.Fatalf("email login should return expires_at, got %v", login["expires_at"])
	}

	// The auth cookie is a session cookie (no Max-Age/Expires) and hardened.
	var authCookie *http.Cookie
	for _, c := range resp.Cookies() {
		if c.Name == "webpass_auth" {
			authCookie = c
		}
	}
	_ = resp.Body.Close()
	if authCookie == nil {
		t.Fatal("email login did not set webpass_auth cookie")
	}
	if authCookie.MaxAge != 0 || !authCookie.Expires.IsZero() {
		t.Fatalf("auth cookie must be session-only, got MaxAge=%d Expires=%v", authCookie.MaxAge, authCookie.Expires)
	}
	if !authCookie.HttpOnly || !authCookie.Secure || authCookie.Path != "/api" || authCookie.SameSite != http.SameSiteStrictMode {
		t.Fatalf("auth cookie flags = %+v", authCookie)
	}
	token := authCookie.Value

	// Wrong password is rejected without revealing whether the email exists.
	resp = doReqWithCSRF(t, ts, "POST", "/api/login",
		`{"email":"USER@example.com","password":"wrongpassword"}`, "", csrf)
	expectStatus(t, resp, http.StatusUnauthorized)
	_ = resp.Body.Close()
	resp = doReqWithCSRF(t, ts, "POST", "/api/login",
		`{"email":"missing@example.com","password":"wrongpassword"}`, "", csrf)
	expectStatus(t, resp, http.StatusUnauthorized)
	_ = resp.Body.Close()

	// Duplicate email is rejected case-insensitively.
	resp = registerWithEmail(t, ts, csrf, "EMAILFP2", "USER@example.com", "password1234")
	expectStatus(t, resp, http.StatusConflict)
	_ = resp.Body.Close()

	// /api/session requires the auth cookie and returns the wrapped key in memory only.
	resp = doReq(t, ts, "GET", "/api/session", "", "")
	expectStatus(t, resp, http.StatusUnauthorized)
	_ = resp.Body.Close()

	resp = doReq(t, ts, "GET", "/api/session", "", token)
	expectStatus(t, resp, http.StatusOK)
	var sess map[string]any
	decodeJSON(t, resp, &sess)
	if sess["fingerprint"] != fp || sess["email"] != "user@example.com" {
		t.Fatalf("session identity = %v / %v", sess["fingerprint"], sess["email"])
	}
	if sess["encrypted_private_key"] != testWrappedKey {
		t.Fatalf("session did not return wrapped key")
	}
	if sess["public_key"] != "pk-"+fp {
		t.Fatalf("session public key = %v", sess["public_key"])
	}
	if sess["label"] != "" || sess["sign_entries"] != false || sess["strict_signing"] != false {
		t.Fatalf("unexpected initial session settings: %v", sess)
	}

	// Settings require CSRF and persist label + signing flags on the server.
	resp = doReqWithCSRF(t, ts, "PUT", "/api/"+fp+"/policy",
		`{"version":2,"policy":"opaque-signed-policy"}`, token, csrf)
	expectStatus(t, resp, http.StatusOK)
	_ = resp.Body.Close()

	resp = doReqWithCSRF(t, ts, "PUT", "/api/"+fp+"/settings",
		`{"label":"My Account","sign_entries":true,"strict_signing":true,"policy_version":2,"policy_strict":true}`, token, "")
	expectStatus(t, resp, http.StatusForbidden)
	_ = resp.Body.Close()

	resp = doReqWithCSRF(t, ts, "PUT", "/api/"+fp+"/settings",
		`{"label":"My Account","sign_entries":true,"strict_signing":true,"policy_version":2,"policy_strict":true}`, token, csrf)
	expectStatus(t, resp, http.StatusOK)
	var settings map[string]any
	decodeJSON(t, resp, &settings)
	if settings["label"] != "My Account" || settings["strict_signing"] != true || settings["policy_version"] != float64(2) {
		t.Fatalf("settings update response = %v", settings)
	}

	// policy_version cannot roll back or claim a newer policy than stored.
	resp = doReqWithCSRF(t, ts, "PUT", "/api/"+fp+"/settings",
		`{"policy_version":1}`, token, csrf)
	expectStatus(t, resp, http.StatusConflict)
	_ = resp.Body.Close()
	resp = doReqWithCSRF(t, ts, "PUT", "/api/"+fp+"/settings",
		`{"policy_version":99}`, token, csrf)
	expectStatus(t, resp, http.StatusConflict)
	_ = resp.Body.Close()

	// Labels reject control characters.
	resp = doReqWithCSRF(t, ts, "PUT", "/api/"+fp+"/settings",
		`{"label":"bad\nlabel"}`, token, csrf)
	expectStatus(t, resp, http.StatusBadRequest)
	_ = resp.Body.Close()

	// Wrapped private key can be replaced after a PGP passphrase change.
	updatedKey := "-----BEGIN PGP PRIVATE KEY BLOCK-----\n\nnew-wrapped-key\n-----END PGP PRIVATE KEY BLOCK-----\n"
	resp = doReqWithCSRF(t, ts, "PUT", "/api/"+fp+"/key",
		fmt.Sprintf(`{"encrypted_private_key":%q}`, updatedKey), token, csrf)
	expectStatus(t, resp, http.StatusOK)
	_ = resp.Body.Close()

	resp = doReqWithCSRF(t, ts, "PUT", "/api/"+fp+"/key",
		`{"encrypted_private_key":"not a key"}`, token, csrf)
	expectStatus(t, resp, http.StatusBadRequest)
	_ = resp.Body.Close()

	resp = doReq(t, ts, "GET", "/api/session", "", token)
	expectStatus(t, resp, http.StatusOK)
	decodeJSON(t, resp, &sess)
	if sess["encrypted_private_key"] != updatedKey || sess["label"] != "My Account" {
		t.Fatalf("session did not reflect updated key/settings: %v", sess)
	}
}

func TestRegistrationIdentityValidation(t *testing.T) {
	s := newTestServer(t)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()
	csrf := getCSRFToken(t, ts)

	cases := []struct {
		name string
		body string
		want int
	}{
		{
			name: "email without key",
			body: `{"password":"password1234","public_key":"pk","fingerprint":"v1","email":"a@example.com"}`,
			want: http.StatusBadRequest,
		},
		{
			name: "key without email",
			body: fmt.Sprintf(`{"password":"password1234","public_key":"pk","fingerprint":"v2","encrypted_private_key":%q}`, testWrappedKey),
			want: http.StatusBadRequest,
		},
		{
			name: "invalid email",
			body: fmt.Sprintf(`{"password":"password1234","public_key":"pk","fingerprint":"v3","email":"not-an-email","encrypted_private_key":%q}`, testWrappedKey),
			want: http.StatusBadRequest,
		},
		{
			name: "invalid wrapped key",
			body: `{"password":"password1234","public_key":"pk","fingerprint":"v4","email":"v4@example.com","encrypted_private_key":"not-armored"}`,
			want: http.StatusBadRequest,
		},
		{
			name: "valid identity",
			body: fmt.Sprintf(`{"password":"password1234","public_key":"pk","fingerprint":"v5","email":"v5@example.com","encrypted_private_key":%q}`, testWrappedKey),
			want: http.StatusCreated,
		},
	}
	for _, tc := range cases {
		resp := doReqWithCSRF(t, ts, "POST", "/api", tc.body, "", csrf)
		if resp.StatusCode != tc.want {
			body := make([]byte, 200)
			n, _ := resp.Body.Read(body)
			t.Fatalf("%s: status = %d, want %d (%s)", tc.name, resp.StatusCode, tc.want, strings.TrimSpace(string(body[:n])))
		}
		_ = resp.Body.Close()
	}
}

func TestEmailLoginRequiresSecondFactor(t *testing.T) {
	s := newTestServer(t)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()
	csrf := getCSRFToken(t, ts)

	fp := "EMAIL2FA"
	resp := registerWithEmail(t, ts, csrf, fp, "mfa@example.com", "password1234")
	expectStatus(t, resp, http.StatusCreated)
	_ = resp.Body.Close()

	// Login with the legacy path to get a session for enabling TOTP.
	resp = doReqWithCSRF(t, ts, "POST", "/api/"+fp+"/login", `{"password":"password1234"}`, "", csrf)
	expectStatus(t, resp, http.StatusOK)
	token := loginCookie(t, resp)

	resp = doReqWithCSRF(t, ts, "POST", "/api/"+fp+"/totp/setup",
		`{"current_password":"password1234"}`, token, csrf)
	expectStatus(t, resp, http.StatusOK)
	var setup struct {
		Secret string `json:"secret"`
	}
	decodeJSON(t, resp, &setup)
	code, err := totp.GenerateCode(setup.Secret, time.Now())
	if err != nil {
		t.Fatalf("generate totp: %v", err)
	}
	resp = doReqWithCSRF(t, ts, "POST", "/api/"+fp+"/totp/confirm",
		fmt.Sprintf(`{"secret":%q,"code":%q,"current_password":"password1234"}`, setup.Secret, code), token, csrf)
	expectStatus(t, resp, http.StatusOK)
	token = loginCookie(t, resp)

	// Email login now asks for the second factor and returns the fingerprint.
	resp = doReqWithCSRF(t, ts, "POST", "/api/login",
		`{"email":"mfa@example.com","password":"password1234"}`, "", csrf)
	expectStatus(t, resp, http.StatusOK)
	var pending map[string]any
	decodeJSON(t, resp, &pending)
	if pending["requires_2fa"] != true || pending["fingerprint"] != fp {
		t.Fatalf("email login 2FA challenge = %v", pending)
	}

	// Complete 2FA using the newly returned fingerprint.
	resp = doReqWithCSRF(t, ts, "POST", "/api/"+fp+"/login/2fa",
		fmt.Sprintf(`{"password":"password1234","totp_code":%q}`, code), "", csrf)
	expectStatus(t, resp, http.StatusOK)
	token2 := loginCookie(t, resp)
	if token2 == "" {
		t.Fatal("2FA login did not set auth cookie")
	}
	_ = token
}

func validWrappedDek(cipher byte) string {
	// salt 16 bytes, iv 12 bytes, ciphertext 48 bytes (>32) base64.
	salt := strings.Repeat("A", 22) + "=="
	iv := strings.Repeat("A", 16)
	ct := base64.StdEncoding.EncodeToString([]byte(strings.Repeat(string([]byte{cipher}), 48)))
	return fmt.Sprintf(`{"v":1,"kdf":"pbkdf2-sha256","iterations":600000,"salt":%q,"iv":%q,"ciphertext":%q}`, salt, iv, ct)
}

func TestWrappedDekEndpoints(t *testing.T) {
	s := newTestServer(t)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()
	csrf := getCSRFToken(t, ts)

	fp := "DEKFP1"
	dek1 := validWrappedDek('A')
	body := fmt.Sprintf(`{"password":"password1234","public_key":"pk","fingerprint":%q,"email":"dek@example.com","encrypted_private_key":%q,"wrapped_dek":%q}`,
		fp, testWrappedKey, dek1)
	resp := doReqWithCSRF(t, ts, "POST", "/api", body, "", csrf)
	expectStatus(t, resp, http.StatusCreated)
	_ = resp.Body.Close()

	resp = doReqWithCSRF(t, ts, "POST", "/api/login",
		`{"email":"dek@example.com","password":"password1234"}`, "", csrf)
	expectStatus(t, resp, http.StatusOK)
	token := loginCookie(t, resp)

	resp = doReq(t, ts, "GET", "/api/session", "", token)
	expectStatus(t, resp, http.StatusOK)
	var sess map[string]any
	decodeJSON(t, resp, &sess)
	if sess["wrapped_dek"] != dek1 {
		t.Fatalf("session wrapped_dek = %v", sess["wrapped_dek"])
	}

	// Invalid wrapped DEK is rejected.
	resp = doReqWithCSRF(t, ts, "PUT", "/api/"+fp+"/dek",
		`{"wrapped_dek":"not-json"}`, token, csrf)
	expectStatus(t, resp, http.StatusBadRequest)
	_ = resp.Body.Close()
	resp = doReqWithCSRF(t, ts, "PUT", "/api/"+fp+"/dek",
		`{"wrapped_dek":"{\"v\":1,\"kdf\":\"pbkdf2-sha256\",\"iterations\":1000,\"salt\":\"A\",\"iv\":\"A\",\"ciphertext\":\"A\"}"}`, token, csrf)
	expectStatus(t, resp, http.StatusBadRequest)
	_ = resp.Body.Close()

	// Updating the DEK requires CSRF.
	dek2 := validWrappedDek('B')
	resp = doReqWithCSRF(t, ts, "PUT", "/api/"+fp+"/dek",
		fmt.Sprintf(`{"wrapped_dek":%q}`, dek2), token, "")
	expectStatus(t, resp, http.StatusForbidden)
	_ = resp.Body.Close()
	resp = doReqWithCSRF(t, ts, "PUT", "/api/"+fp+"/dek",
		fmt.Sprintf(`{"wrapped_dek":%q}`, dek2), token, csrf)
	expectStatus(t, resp, http.StatusOK)
	_ = resp.Body.Close()

	// Password change updates the wrapped DEK atomically.
	dek3 := validWrappedDek('C')
	resp = doReqWithCSRF(t, ts, "POST", "/api/"+fp+"/password",
		fmt.Sprintf(`{"current_password":"password1234","new_password":"newpassword1234","wrapped_dek":%q}`, dek3), token, csrf)
	expectStatus(t, resp, http.StatusOK)
	_ = resp.Body.Close()

	resp = doReqWithCSRF(t, ts, "POST", "/api/login",
		`{"email":"dek@example.com","password":"newpassword1234"}`, "", csrf)
	expectStatus(t, resp, http.StatusOK)
	token = loginCookie(t, resp)
	resp = doReq(t, ts, "GET", "/api/session", "", token)
	expectStatus(t, resp, http.StatusOK)
	decodeJSON(t, resp, &sess)
	if sess["wrapped_dek"] != dek3 {
		t.Fatalf("wrapped_dek after password change = %v", sess["wrapped_dek"])
	}
}

func TestAccountNameLoginAndUniqueness(t *testing.T) {
	t.Setenv("RATE_LIMIT_ATTEMPTS", "100")
	s := newTestServer(t)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()

	csrf := getCSRFToken(t, ts)
	register := func(fp, email, label string) *http.Response {
		body := fmt.Sprintf(`{"password":"password1234","public_key":"pk-%s","fingerprint":%q,"email":%q,"encrypted_private_key":%q,"wrapped_dek":%q,"label":%q}`,
			fp, fp, email, testWrappedKey, validWrappedDek('N'), label)
		return doReqWithCSRF(t, ts, "POST", "/api", body, "", csrf)
	}

	resp := register("namefp1", "name1@example.com", "Personal")
	expectStatus(t, resp, http.StatusCreated)
	_ = resp.Body.Close()

	// Account names are unique case-insensitively.
	resp = register("namefp2", "name2@example.com", "personal")
	expectStatus(t, resp, http.StatusConflict)
	_ = resp.Body.Close()

	// '@' is reserved for email login IDs.
	resp = register("namefp3", "name3@example.com", "bad@name")
	expectStatus(t, resp, http.StatusBadRequest)
	_ = resp.Body.Close()

	// Login by account name (case-insensitive, surrounding spaces ignored).
	resp = doReqWithCSRF(t, ts, "POST", "/api/login",
		`{"email":"  PERSONAL ","password":"password1234"}`, "", csrf)
	expectStatus(t, resp, http.StatusOK)
	var login map[string]any
	decodeJSON(t, resp, &login)
	if login["fingerprint"] != "namefp1" || login["email"] != "name1@example.com" {
		t.Fatalf("account name login = %v", login)
	}
	token := loginCookie(t, resp)

	// Renaming the account changes the login name; old name stops working.
	resp = doReqWithCSRF(t, ts, "PUT", "/api/namefp1/settings",
		`{"label":"Work Vault"}`, token, csrf)
	expectStatus(t, resp, http.StatusOK)
	_ = resp.Body.Close()

	resp = doReqWithCSRF(t, ts, "POST", "/api/login",
		`{"email":"personal","password":"password1234"}`, "", csrf)
	expectStatus(t, resp, http.StatusUnauthorized)
	_ = resp.Body.Close()

	resp = doReqWithCSRF(t, ts, "POST", "/api/login",
		`{"email":"work vault","password":"password1234"}`, "", csrf)
	expectStatus(t, resp, http.StatusOK)
	decodeJSON(t, resp, &login)
	if login["fingerprint"] != "namefp1" {
		t.Fatalf("renamed account login = %v", login)
	}
	_ = resp.Body.Close()

	// Another account cannot take the same name at registration or on update.
	resp = register("namefp4", "name4@example.com", "WORK VAULT")
	expectStatus(t, resp, http.StatusConflict)
	_ = resp.Body.Close()

	resp = register("namefp5", "name5@example.com", "Other")
	expectStatus(t, resp, http.StatusCreated)
	_ = resp.Body.Close()
	otherToken := loginToken(t, ts, "namefp5", "password1234")
	resp = doReqWithCSRF(t, ts, "PUT", "/api/namefp5/settings",
		`{"label":"work vault"}`, otherToken, csrf)
	expectStatus(t, resp, http.StatusConflict)
	_ = resp.Body.Close()

	// Clearing the account name falls back to email login only.
	resp = doReqWithCSRF(t, ts, "PUT", "/api/namefp1/settings",
		`{"label":""}`, token, csrf)
	expectStatus(t, resp, http.StatusOK)
	_ = resp.Body.Close()
	resp = doReqWithCSRF(t, ts, "POST", "/api/login",
		`{"email":"work vault","password":"password1234"}`, "", csrf)
	expectStatus(t, resp, http.StatusUnauthorized)
	_ = resp.Body.Close()
}
