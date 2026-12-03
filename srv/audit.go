package srv

import (
	"context"
	"log/slog"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/johnwmail/webpass/db/dbgen"
)

const (
	auditUserAgentMax = 255
	auditDetailMax    = 200
	auditListLimit    = 100

	defaultAuditRetentionDays = 90
	defaultAuditMaxPerAccount = 5000
	auditPruneInitialDelay    = time.Minute
	auditPruneInterval        = 24 * time.Hour
)

// auditRetention bounds how long audit rows are kept and how many one account
// (or the shared "unknown account" bucket) may accumulate.
type auditRetention struct {
	days       int
	perAccount int
}

// auditRetentionFromEnv reads AUDIT_RETENTION_DAYS (1-3650, default 90) and
// AUDIT_MAX_ROWS_PER_ACCOUNT (100-1000000, default 5000).
func auditRetentionFromEnv() auditRetention {
	r := auditRetention{days: defaultAuditRetentionDays, perAccount: defaultAuditMaxPerAccount}
	if raw := strings.TrimSpace(os.Getenv("AUDIT_RETENTION_DAYS")); raw != "" {
		if v, err := strconv.Atoi(raw); err == nil && v >= 1 && v <= 3650 {
			r.days = v
		} else {
			slog.Warn("invalid AUDIT_RETENTION_DAYS, using default", "value", raw, "default", defaultAuditRetentionDays)
		}
	}
	if raw := strings.TrimSpace(os.Getenv("AUDIT_MAX_ROWS_PER_ACCOUNT")); raw != "" {
		if v, err := strconv.Atoi(raw); err == nil && v >= 100 && v <= 1_000_000 {
			r.perAccount = v
		} else {
			slog.Warn("invalid AUDIT_MAX_ROWS_PER_ACCOUNT, using default", "value", raw, "default", defaultAuditMaxPerAccount)
		}
	}
	return r
}

// pruneAuditLog deletes rows older than the retention window and trims every
// account to its newest perAccount rows. It returns the number of rows removed.
func (s *Server) pruneAuditLog(ctx context.Context, r auditRetention) (int64, error) {
	cutoff := time.Now().UTC().AddDate(0, 0, -r.days)
	old, err := s.Q.DeleteAuditLogBefore(ctx, cutoff)
	if err != nil {
		return 0, err
	}
	// Keep only the newest rows per fingerprint. Not expressible in sqlc (it
	// cannot type a window-function subquery), hence the direct statement.
	res, err := s.DB.ExecContext(ctx, `
DELETE FROM audit_log
WHERE id IN (
    SELECT id FROM (
        SELECT id, ROW_NUMBER() OVER (
            PARTITION BY fingerprint ORDER BY created_at DESC, id DESC
        ) AS rn
        FROM audit_log
    )
    WHERE rn > ?
)`, r.perAccount)
	if err != nil {
		return old, err
	}
	trimmed, err := res.RowsAffected()
	if err != nil {
		return old, err
	}
	return old + trimmed, nil
}

// auditPruneLoop prunes the audit log shortly after startup and then daily,
// until stop is closed.
func (s *Server) auditPruneLoop(stop <-chan struct{}) {
	r := auditRetentionFromEnv()
	timer := time.NewTimer(auditPruneInitialDelay)
	defer timer.Stop()
	for {
		select {
		case <-stop:
			return
		case <-timer.C:
			ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
			n, err := s.pruneAuditLog(ctx, r)
			cancel()
			if err != nil {
				slog.Warn("audit log prune failed", "error", err)
			} else if n > 0 {
				slog.Info("audit log pruned", "rows", n)
			}
			timer.Reset(auditPruneInterval)
		}
	}
}

// audit records a security-relevant event. Failures are logged but never
// prevent the operation that triggered them.
func (s *Server) audit(r *http.Request, fingerprint, event, detail string) {
	if s == nil || s.Q == nil || r == nil {
		return
	}
	ua := r.UserAgent()
	if len(ua) > auditUserAgentMax {
		ua = ua[:auditUserAgentMax]
	}
	if len(detail) > auditDetailMax {
		detail = detail[:auditDetailMax]
	}

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	if err := s.Q.InsertAuditLog(ctx, dbgen.InsertAuditLogParams{
		Fingerprint: fingerprint,
		Event:       event,
		Ip:          getClientIP(r),
		UserAgent:   ua,
		Detail:      detail,
	}); err != nil {
		slog.Warn("audit log insert failed", "event", event, "error", err)
	}
}

// GET /api/{fingerprint}/audit — recent security events for the account
func (s *Server) handleAuditLog(w http.ResponseWriter, r *http.Request) {
	fp := r.PathValue("fingerprint")
	logs, err := s.Q.ListAuditLog(r.Context(), dbgen.ListAuditLogParams{
		Fingerprint: fp,
		Limit:       auditListLimit,
	})
	if err != nil {
		slog.Error("list audit log", "error", err)
		jsonError(w, "internal error", http.StatusInternalServerError)
		return
	}

	type entry struct {
		ID        int64     `json:"id"`
		Event     string    `json:"event"`
		IP        string    `json:"ip"`
		UserAgent string    `json:"user_agent"`
		Detail    string    `json:"detail"`
		CreatedAt time.Time `json:"created_at"`
	}
	entries := make([]entry, len(logs))
	for i, l := range logs {
		entries[i] = entry{
			ID:        l.ID,
			Event:     l.Event,
			IP:        l.Ip,
			UserAgent: l.UserAgent,
			Detail:    l.Detail,
			CreatedAt: l.CreatedAt,
		}
	}
	jsonOK(w, map[string]any{"logs": entries})
}
