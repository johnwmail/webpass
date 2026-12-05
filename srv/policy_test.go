package srv

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type policyResponse struct {
	Version int64   `json:"version"`
	Policy  *string `json:"policy"`
}

func policyBody(version int64, policy string) string {
	return fmt.Sprintf(`{"version":%d,"policy":%q}`, version, policy)
}

func newPolicyTestAccount(t *testing.T, fp string) (*Server, *httptest.Server, string, string) {
	t.Helper()
	t.Setenv("RATE_LIMIT_ATTEMPTS", "100")
	s := newTestServer(t)
	ts := httptest.NewServer(s.Handler())
	t.Cleanup(ts.Close)
	csrf := getCSRFToken(t, ts)
	resp := doReq(t, ts, "POST", "/api", fmt.Sprintf(`{"password":"password1234","public_key":"pk","fingerprint":%q}`, fp), "")
	expectStatus(t, resp, http.StatusCreated)
	_ = resp.Body.Close()
	return s, ts, loginToken(t, ts, fp, "password1234"), csrf
}

func TestPolicyEmptyByDefault(t *testing.T) {
	_, ts, token, _ := newPolicyTestAccount(t, "pol1")

	resp := doReq(t, ts, "GET", "/api/pol1/policy", "", token)
	expectStatus(t, resp, http.StatusOK)
	var got policyResponse
	decodeJSON(t, resp, &got)
	if got.Version != 0 || got.Policy != nil {
		t.Fatalf("expected empty policy, got %+v", got)
	}
}

func TestPolicyRoundTripAndMonotonicVersion(t *testing.T) {
	_, ts, token, csrf := newPolicyTestAccount(t, "pol2")

	resp := doReqWithCSRF(t, ts, "PUT", "/api/pol2/policy", policyBody(1, "signed-v1"), token, csrf)
	expectStatus(t, resp, http.StatusOK)
	_ = resp.Body.Close()

	resp = doReq(t, ts, "GET", "/api/pol2/policy", "", token)
	expectStatus(t, resp, http.StatusOK)
	var got policyResponse
	decodeJSON(t, resp, &got)
	if got.Version != 1 || got.Policy == nil || *got.Policy != "signed-v1" {
		t.Fatalf("unexpected policy: %+v", got)
	}

	// A higher version replaces it.
	resp = doReqWithCSRF(t, ts, "PUT", "/api/pol2/policy", policyBody(2, "signed-v2"), token, csrf)
	expectStatus(t, resp, http.StatusOK)
	_ = resp.Body.Close()

	// The same or a lower version is refused: a policy cannot be rolled back.
	for _, v := range []int64{2, 1} {
		resp = doReqWithCSRF(t, ts, "PUT", "/api/pol2/policy", policyBody(v, "old"), token, csrf)
		expectStatus(t, resp, http.StatusConflict)
		_ = resp.Body.Close()
	}

	resp = doReq(t, ts, "GET", "/api/pol2/policy", "", token)
	expectStatus(t, resp, http.StatusOK)
	decodeJSON(t, resp, &got)
	if got.Version != 2 || got.Policy == nil || *got.Policy != "signed-v2" {
		t.Fatalf("policy was changed by a rejected update: %+v", got)
	}
}

func TestPolicyValidation(t *testing.T) {
	_, ts, token, csrf := newPolicyTestAccount(t, "pol3")

	cases := []struct {
		name   string
		body   string
		status int
	}{
		{"invalid json", `{`, http.StatusBadRequest},
		{"missing version", `{"policy":"x"}`, http.StatusBadRequest},
		{"zero version", policyBody(0, "x"), http.StatusBadRequest},
		{"negative version", policyBody(-3, "x"), http.StatusBadRequest},
		{"empty policy", policyBody(1, ""), http.StatusBadRequest},
		{"version jumps too far", policyBody(maxPolicyVersionStep+1, "x"), http.StatusBadRequest},
		{"policy too large", policyBody(1, strings.Repeat("a", maxPolicyBytes+1)), http.StatusRequestEntityTooLarge},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resp := doReqWithCSRF(t, ts, "PUT", "/api/pol3/policy", tc.body, token, csrf)
			expectStatus(t, resp, tc.status)
			_ = resp.Body.Close()
		})
	}

	// Nothing was stored by the rejected requests.
	resp := doReq(t, ts, "GET", "/api/pol3/policy", "", token)
	expectStatus(t, resp, http.StatusOK)
	var got policyResponse
	decodeJSON(t, resp, &got)
	if got.Version != 0 || got.Policy != nil {
		t.Fatalf("rejected requests stored a policy: %+v", got)
	}

	// The largest allowed step is accepted.
	resp = doReqWithCSRF(t, ts, "PUT", "/api/pol3/policy", policyBody(maxPolicyVersionStep, "x"), token, csrf)
	expectStatus(t, resp, http.StatusOK)
	_ = resp.Body.Close()
}

func TestPolicyRequiresAuthAndOwnFingerprint(t *testing.T) {
	_, ts, token, csrf := newPolicyTestAccount(t, "pol4")

	// No token.
	resp := doReq(t, ts, "GET", "/api/pol4/policy", "", "")
	expectStatus(t, resp, http.StatusUnauthorized)
	_ = resp.Body.Close()
	resp = doReqWithCSRF(t, ts, "PUT", "/api/pol4/policy", policyBody(1, "x"), "", csrf)
	expectStatus(t, resp, http.StatusUnauthorized)
	_ = resp.Body.Close()

	// A valid token for another account's path is refused.
	resp = doReq(t, ts, "POST", "/api", `{"password":"password1234","public_key":"pk","fingerprint":"pol4other"}`, "")
	expectStatus(t, resp, http.StatusCreated)
	_ = resp.Body.Close()
	otherToken := loginToken(t, ts, "pol4other", "password1234")
	resp = doReq(t, ts, "GET", "/api/pol4/policy", "", otherToken)
	if resp.StatusCode != http.StatusUnauthorized && resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 401/403 for a foreign token, got %d", resp.StatusCode)
	}
	_ = resp.Body.Close()
	resp = doReqWithCSRF(t, ts, "PUT", "/api/pol4/policy", policyBody(1, "x"), otherToken, csrf)
	if resp.StatusCode != http.StatusUnauthorized && resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 401/403 for a foreign token, got %d", resp.StatusCode)
	}
	_ = resp.Body.Close()

	// The owner is unaffected.
	resp = doReqWithCSRF(t, ts, "PUT", "/api/pol4/policy", policyBody(1, "x"), token, csrf)
	expectStatus(t, resp, http.StatusOK)
	_ = resp.Body.Close()
}

func TestPolicyIsolatedPerAccount(t *testing.T) {
	_, ts, token, csrf := newPolicyTestAccount(t, "pol5a")
	resp := doReq(t, ts, "POST", "/api", `{"password":"password1234","public_key":"pk","fingerprint":"pol5b"}`, "")
	expectStatus(t, resp, http.StatusCreated)
	_ = resp.Body.Close()
	tokenB := loginToken(t, ts, "pol5b", "password1234")

	resp = doReqWithCSRF(t, ts, "PUT", "/api/pol5a/policy", policyBody(1, "for-a"), token, csrf)
	expectStatus(t, resp, http.StatusOK)
	_ = resp.Body.Close()

	resp = doReq(t, ts, "GET", "/api/pol5b/policy", "", tokenB)
	expectStatus(t, resp, http.StatusOK)
	var got policyResponse
	decodeJSON(t, resp, &got)
	if got.Version != 0 || got.Policy != nil {
		t.Fatalf("account B sees A's policy: %+v", got)
	}
}

func TestPolicyDeletedWithAccount(t *testing.T) {
	s, ts, token, csrf := newPolicyTestAccount(t, "pol6")

	resp := doReqWithCSRF(t, ts, "PUT", "/api/pol6/policy", policyBody(1, "x"), token, csrf)
	expectStatus(t, resp, http.StatusOK)
	_ = resp.Body.Close()

	resp = doReqWithCSRF(t, ts, "DELETE", "/api/pol6/account", `{"current_password":"password1234"}`, token, csrf)
	expectStatus(t, resp, http.StatusNoContent)
	_ = resp.Body.Close()

	if _, err := s.Q.GetAccountPolicy(context.Background(), "pol6"); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("expected the policy to be deleted with the account, got err=%v", err)
	}
}

func TestPolicyUpdateRateLimit(t *testing.T) {
	t.Setenv("POLICY_RATE_LIMIT", "2")
	_, ts, token, csrf := newPolicyTestAccount(t, "pollimit")

	for i := int64(1); i <= 2; i++ {
		resp := doReqWithCSRF(t, ts, "PUT", "/api/pollimit/policy", policyBody(i, "x"), token, csrf)
		expectStatus(t, resp, http.StatusOK)
		_ = resp.Body.Close()
	}

	// The third update is refused; the stored policy is unchanged.
	resp := doReqWithCSRF(t, ts, "PUT", "/api/pollimit/policy", policyBody(3, "y"), token, csrf)
	expectStatus(t, resp, http.StatusTooManyRequests)
	_ = resp.Body.Close()

	resp = doReq(t, ts, "GET", "/api/pollimit/policy", "", token)
	expectStatus(t, resp, http.StatusOK)
	var got policyResponse
	decodeJSON(t, resp, &got)
	if got.Version != 2 || got.Policy == nil || *got.Policy != "x" {
		t.Fatalf("rate-limited update changed the policy: %+v", got)
	}
}
