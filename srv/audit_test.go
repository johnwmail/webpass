package srv

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/johnwmail/webpass/db/dbgen"
)

func countAudit(t *testing.T, s *Server, fp string) int {
	t.Helper()
	var n int
	if err := s.DB.QueryRow("SELECT COUNT(*) FROM audit_log WHERE fingerprint = ?", fp).Scan(&n); err != nil {
		t.Fatalf("count audit: %v", err)
	}
	return n
}

func TestPruneAuditLog(t *testing.T) {
	s := newTestServer(t)
	ctx := context.Background()

	insert := func(fp string, n int) {
		for i := 0; i < n; i++ {
			if err := s.Q.InsertAuditLog(ctx, dbgen.InsertAuditLogParams{Fingerprint: fp, Event: "e", Ip: "1.2.3.4"}); err != nil {
				t.Fatal(err)
			}
		}
	}
	insert("acct", 10)
	insert("flood", 150)

	// Age a few rows beyond the retention window.
	if _, err := s.DB.Exec("UPDATE audit_log SET created_at = datetime('now','-100 days') WHERE fingerprint = 'acct' AND id % 2 = 0"); err != nil {
		t.Fatal(err)
	}
	before := countAudit(t, s, "acct")

	removed, err := s.pruneAuditLog(ctx, auditRetention{days: 90, perAccount: 100})
	if err != nil {
		t.Fatalf("prune: %v", err)
	}
	if removed == 0 {
		t.Fatal("expected rows to be removed")
	}
	if got := countAudit(t, s, "flood"); got != 100 {
		t.Errorf("flood bucket should be capped at 100, got %d", got)
	}
	if got := countAudit(t, s, "acct"); got >= before || got == 0 {
		t.Errorf("old rows should be removed but recent ones kept: before=%d after=%d", before, got)
	}
}

func TestAuditRetentionFromEnv(t *testing.T) {
	t.Setenv("AUDIT_RETENTION_DAYS", "")
	t.Setenv("AUDIT_MAX_ROWS_PER_ACCOUNT", "")
	if r := auditRetentionFromEnv(); r.days != 90 || r.perAccount != 5000 {
		t.Fatalf("defaults: %+v", r)
	}
	t.Setenv("AUDIT_RETENTION_DAYS", "30")
	t.Setenv("AUDIT_MAX_ROWS_PER_ACCOUNT", "250")
	if r := auditRetentionFromEnv(); r.days != 30 || r.perAccount != 250 {
		t.Fatalf("custom: %+v", r)
	}
	t.Setenv("AUDIT_RETENTION_DAYS", "0")
	t.Setenv("AUDIT_MAX_ROWS_PER_ACCOUNT", "5")
	if r := auditRetentionFromEnv(); r.days != 90 || r.perAccount != 5000 {
		t.Fatalf("invalid values must fall back to defaults: %+v", r)
	}
}

// Unauthenticated callers must not be able to create audit keys by inventing
// fingerprints.
func TestUnknownAccountLoginDoesNotCreatePerFingerprintAuditRows(t *testing.T) {
	s := newTestServer(t)
	ts := httptest.NewServer(s.Handler())
	defer ts.Close()

	for i := 0; i < 3; i++ {
		fp := fmt.Sprintf("ghost%d", i)
		resp := doReq(t, ts, "POST", "/api/"+fp+"/login", `{"password":"whatever-password"}`, "")
		expectStatus(t, resp, http.StatusUnauthorized)
		if n := countAudit(t, s, fp); n != 0 {
			t.Fatalf("audit row created for unknown fingerprint %s", fp)
		}
	}
	if n := countAudit(t, s, ""); n != 3 {
		t.Fatalf("expected 3 rows in the shared bucket, got %d", n)
	}
}
