package srv

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pquerna/otp/totp"
)

func TestValidateTOTPSecret(t *testing.T) {
	tests := []struct {
		secret string
		ok     bool
	}{
		{"JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP", true}, // 20 bytes
		{"jbswy3dpehpk3pxpjbswy3dpehpk3pxp", true}, // case-insensitive
		{"GEZDGNBVGY3TQOJQGEZDGNBVGY======", true}, // 16 bytes, padded
		{"JBSWY3DPEHPK3PXP", false},                // 10 bytes: too short
		{"AAAA", false},
		{"", false},
		{"not base32 !!!", false},
		{"1111111111111111111111111111111", false}, // '1' is not in the base32 alphabet
	}
	for _, tt := range tests {
		err := validateTOTPSecret(tt.secret)
		if (err == nil) != tt.ok {
			t.Errorf("validateTOTPSecret(%q) err=%v, want ok=%v", tt.secret, err, tt.ok)
		}
	}
}

// enableTOTP registers an account and turns on TOTP, returning the secret.
func enableTOTP(t *testing.T, s *Server, ts *httptest.Server, fp string) string {
	t.Helper()
	csrf := getCSRFToken(t, ts)
	expectStatus(t, doReq(t, ts, "POST", "/api",
		`{"password":"password1234","public_key":"pk","fingerprint":"`+fp+`"}`, ""), http.StatusCreated)
	resp := doReq(t, ts, "POST", "/api/"+fp+"/login", `{"password":"password1234"}`, "")
	expectStatus(t, resp, http.StatusOK)
	token := loginCookie(t, resp)

	resp = doReqWithCSRF(t, ts, "POST", "/api/"+fp+"/totp/setup", `{"current_password":"password1234"}`, token, csrf)
	expectStatus(t, resp, http.StatusOK)
	var setup map[string]string
	decodeJSON(t, resp, &setup)
	code, _ := totp.GenerateCode(setup["secret"], time.Now())
	resp = doReqWithCSRF(t, ts, "POST", "/api/"+fp+"/totp/confirm",
		`{"secret":"`+setup["secret"]+`","code":"`+code+`","current_password":"password1234"}`, token, csrf)
	expectStatus(t, resp, http.StatusOK)
	_ = resp.Body.Close()
	return setup["secret"]
}

func TestTOTPConfirmRejectsWeakSecret(t *testing.T) {
	s := newTestServer(t)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()
	csrf := getCSRFToken(t, ts)

	expectStatus(t, doReq(t, ts, "POST", "/api",
		`{"password":"password1234","public_key":"pk","fingerprint":"weak1"}`, ""), http.StatusCreated)
	resp := doReq(t, ts, "POST", "/api/weak1/login", `{"password":"password1234"}`, "")
	expectStatus(t, resp, http.StatusOK)
	token := loginCookie(t, resp)

	const weak = "JBSWY3DPEHPK3PXP" // valid base32, only 80 bits
	code, _ := totp.GenerateCode(weak, time.Now())
	resp = doReqWithCSRF(t, ts, "POST", "/api/weak1/totp/confirm",
		`{"secret":"`+weak+`","code":"`+code+`","current_password":"password1234"}`, token, csrf)
	expectStatus(t, resp, http.StatusBadRequest)
}

// The same TOTP code submitted concurrently must be accepted at most once.
func TestTOTPReplayRaceAcceptsCodeOnce(t *testing.T) {
	t.Setenv("RATE_LIMIT_ATTEMPTS", "100")
	s := newTestServer(t)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()

	secret := enableTOTP(t, s, ts, "race1")
	// Make the confirmation code unusable so the test controls the step.
	if _, err := s.DB.Exec(`UPDATE users SET last_totp_step = 0 WHERE fingerprint = 'race1'`); err != nil {
		t.Fatal(err)
	}
	code, _ := totp.GenerateCode(secret, time.Now())
	body := `{"password":"password1234","totp_code":"` + code + `"}`
	csrf := getCSRFToken(t, ts)

	const n = 8
	statuses := make([]int, n)
	var wg sync.WaitGroup
	start := make(chan struct{})
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			req, _ := http.NewRequest("POST", ts.URL+"/api/race1/login/2fa", strings.NewReader(body))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("X-CSRF-Token", csrf)
			req.AddCookie(&http.Cookie{Name: "webpass_csrf", Value: csrf, Path: "/"})
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				statuses[i] = -1
				return
			}
			_ = resp.Body.Close()
			statuses[i] = resp.StatusCode
		}(i)
	}
	close(start)
	wg.Wait()

	ok := 0
	for _, st := range statuses {
		if st == http.StatusOK {
			ok++
		}
	}
	if ok != 1 {
		t.Fatalf("expected exactly one successful login for a replayed code, got %d (%v)", ok, statuses)
	}
}
