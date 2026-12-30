package srv

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/pquerna/otp/totp"
)

func newTOTPTestAccount(t *testing.T, fp string) (*httptest.Server, string, string) {
	t.Helper()
	t.Setenv("RATE_LIMIT_ATTEMPTS", "100")
	s := newTestServer(t)
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(ts.Close)

	csrf := getCSRFToken(t, ts)
	resp := doReq(t, ts, "POST", "/api", fmt.Sprintf(`{"password":"password1234","public_key":"pk","fingerprint":%q}`, fp), "")
	expectStatus(t, resp, http.StatusCreated)
	_ = resp.Body.Close()

	return ts, loginToken(t, ts, fp, "password1234"), csrf
}

func getTOTPStatus(t *testing.T, ts *httptest.Server, fp, token string) bool {
	t.Helper()
	resp := doReq(t, ts, "GET", "/api/"+fp+"/totp/status", "", token)
	expectStatus(t, resp, http.StatusOK)
	var status struct {
		Enabled bool `json:"enabled"`
	}
	decodeJSON(t, resp, &status)
	return status.Enabled
}

// enableTOTP runs setup + confirm and returns the rotated token, the one-time
// recovery codes and the TOTP secret.
func enableTOTPWithSession(t *testing.T, ts *httptest.Server, fp, token, csrf string) (string, []string, string) {
	t.Helper()

	resp := doReqWithCSRF(t, ts, "POST", "/api/"+fp+"/totp/setup", `{"current_password":"password1234"}`, token, csrf)
	expectStatus(t, resp, http.StatusOK)
	var setup struct {
		Secret string `json:"secret"`
	}
	decodeJSON(t, resp, &setup)
	if setup.Secret == "" {
		t.Fatal("setup returned an empty secret")
	}

	code, err := totp.GenerateCode(setup.Secret, time.Now())
	if err != nil {
		t.Fatalf("generate code: %v", err)
	}
	resp = doReqWithCSRF(t, ts, "POST", "/api/"+fp+"/totp/confirm", fmt.Sprintf(`{"secret":%q,"code":%q,"current_password":"password1234"}`, setup.Secret, code), token, csrf)
	expectStatus(t, resp, http.StatusOK)
	var confirm struct {
		Enabled       bool     `json:"enabled"`
		RecoveryCodes []string `json:"recovery_codes"`
	}
	decodeJSON(t, resp, &confirm)
	rotated := authCookieValue(resp)
	if !confirm.Enabled || rotated == "" {
		t.Fatalf("unexpected confirm response (cookie rotated=%v): %+v", rotated != "", confirm)
	}
	return rotated, confirm.RecoveryCodes, setup.Secret
}

func TestTOTPStatusRequiresAuth(t *testing.T) {
	ts, _, _ := newTOTPTestAccount(t, "totpstatus1")

	resp := doReq(t, ts, "GET", "/api/totpstatus1/totp/status", "", "")
	expectStatus(t, resp, http.StatusUnauthorized)
	_ = resp.Body.Close()
}

func TestTOTPStatusReflectsEnabledAndDisabled(t *testing.T) {
	ts, token, csrf := newTOTPTestAccount(t, "totpstatus2")

	if getTOTPStatus(t, ts, "totpstatus2", token) {
		t.Fatal("2FA should start disabled")
	}

	token, _, _ = enableTOTPWithSession(t, ts, "totpstatus2", token, csrf)
	if !getTOTPStatus(t, ts, "totpstatus2", token) {
		t.Fatal("status should report enabled after confirm")
	}
}

func TestTOTPDisableRequiresPasswordAndCode(t *testing.T) {
	ts, token, csrf := newTOTPTestAccount(t, "totpdisable1")
	var secret string
	token, _, secret = enableTOTPWithSession(t, ts, "totpdisable1", token, csrf)

	// Wrong password.
	resp := doReqWithCSRF(t, ts, "POST", "/api/totpdisable1/totp/disable", `{"current_password":"wrong-password","code":"000000"}`, token, csrf)
	expectStatus(t, resp, http.StatusUnauthorized)
	_ = resp.Body.Close()

	// Wrong code: valid at a completely different time step.
	oldCode, err := totp.GenerateCode(secret, time.Now().Add(-10*time.Minute))
	if err != nil {
		t.Fatalf("generate old code: %v", err)
	}
	resp = doReqWithCSRF(t, ts, "POST", "/api/totpdisable1/totp/disable", fmt.Sprintf(`{"current_password":"password1234","code":%q}`, oldCode), token, csrf)
	expectStatus(t, resp, http.StatusUnauthorized)
	_ = resp.Body.Close()

	if !getTOTPStatus(t, ts, "totpdisable1", token) {
		t.Fatal("failed attempts must not disable 2FA")
	}
}

func TestTOTPDisableWithCurrentCode(t *testing.T) {
	ts, token, csrf := newTOTPTestAccount(t, "totpdisable2")
	var secret string
	token, _, secret = enableTOTPWithSession(t, ts, "totpdisable2", token, csrf)

	code, err := totp.GenerateCode(secret, time.Now())
	if err != nil {
		t.Fatalf("generate code: %v", err)
	}
	resp := doReqWithCSRF(t, ts, "POST", "/api/totpdisable2/totp/disable", fmt.Sprintf(`{"current_password":"password1234","code":%q}`, code), token, csrf)
	expectStatus(t, resp, http.StatusOK)
	var body struct {
		Enabled bool `json:"enabled"`
	}
	decodeJSON(t, resp, &body)
	if body.Enabled {
		t.Fatal("disable response should report enabled=false")
	}

	if getTOTPStatus(t, ts, "totpdisable2", token) {
		t.Fatal("status should report disabled")
	}

	// A second disable is rejected because 2FA is already off.
	resp = doReqWithCSRF(t, ts, "POST", "/api/totpdisable2/totp/disable", fmt.Sprintf(`{"current_password":"password1234","code":%q}`, code), token, csrf)
	expectStatus(t, resp, http.StatusBadRequest)
	_ = resp.Body.Close()
}

func TestTOTPDisableWithRecoveryCode(t *testing.T) {
	ts, token, csrf := newTOTPTestAccount(t, "totpdisable3")
	token, codes, _ := enableTOTPWithSession(t, ts, "totpdisable3", token, csrf)
	if len(codes) == 0 {
		t.Fatal("confirm should return recovery codes")
	}

	resp := doReqWithCSRF(t, ts, "POST", "/api/totpdisable3/totp/disable", fmt.Sprintf(`{"current_password":"password1234","code":%q}`, codes[0]), token, csrf)
	expectStatus(t, resp, http.StatusOK)
	_ = resp.Body.Close()

	if getTOTPStatus(t, ts, "totpdisable3", token) {
		t.Fatal("status should report disabled after using a recovery code")
	}
}
