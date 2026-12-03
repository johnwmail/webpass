package srv

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestGitSyncRateLimitFromEnv(t *testing.T) {
	t.Setenv("GIT_SYNC_RATE_LIMIT", "")
	if got := gitSyncRateLimit(); got != 20 {
		t.Fatalf("default = %d", got)
	}
	t.Setenv("GIT_SYNC_RATE_LIMIT", "3")
	if got := gitSyncRateLimit(); got != 3 {
		t.Fatalf("custom = %d", got)
	}
	for _, bad := range []string{"0", "-1", "x", "5000"} {
		t.Setenv("GIT_SYNC_RATE_LIMIT", bad)
		if got := gitSyncRateLimit(); got != 20 {
			t.Fatalf("%q should fall back to 20, got %d", bad, got)
		}
	}
}

// Push and pull share one per-account budget; the budget is independent of the
// login rate limiter and of other accounts.
func TestGitPushPullAreRateLimitedPerAccount(t *testing.T) {
	t.Setenv("GIT_SYNC_RATE_LIMIT", "3")
	s := newTestServer(t)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()

	login := func(fp string) string {
		t.Helper()
		expectStatus(t, doReq(t, ts, "POST", "/api",
			`{"password":"password1234","public_key":"pk","fingerprint":"`+fp+`"}`, ""), http.StatusCreated)
		resp := doReq(t, ts, "POST", "/api/"+fp+"/login", `{"password":"password1234"}`, "")
		expectStatus(t, resp, http.StatusOK)
		var lr map[string]string
		decodeJSON(t, resp, &lr)
		return lr["token"]
	}
	tokA := login("gitrl-a")
	tokB := login("gitrl-b")

	// Requests without a token fail fast (400) but still consume the budget.
	for i, op := range []string{"push", "pull", "push"} {
		resp := doReq(t, ts, "POST", "/api/gitrl-a/git/"+op, `{}`, tokA)
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("attempt %d: expected 400, got %d", i+1, resp.StatusCode)
		}
		_ = resp.Body.Close()
	}
	for _, op := range []string{"push", "pull"} {
		expectStatus(t, doReq(t, ts, "POST", "/api/gitrl-a/git/"+op, `{}`, tokA), http.StatusTooManyRequests)
	}

	// Another account is unaffected.
	resp := doReq(t, ts, "POST", "/api/gitrl-b/git/push", `{}`, tokB)
	expectStatus(t, resp, http.StatusBadRequest)
}
