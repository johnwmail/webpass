import { useState, useEffect } from 'preact/hooks';
import { session } from '../lib/session';
import { Clock } from 'lucide-preact';

interface Props {
  onExpired: () => void;
}

export function SessionTimer({ onExpired }: Props) {
  const [remaining, setRemaining] = useState(session.remainingSeconds());
  const [idle, setIdle] = useState(session.idleRemainingSeconds());

  useEffect(() => {
    // If no expiry time is set, don't start the timer
    if (remaining <= 0) {
      return;
    }

    const timer = setInterval(() => {
      const secs = session.remainingSeconds();
      setRemaining(secs);
      setIdle(session.idleRemainingSeconds());
      if (secs <= 0) {
        clearInterval(timer);
        // Session expired — clear client state and notify parent
        // The server-side cookie is also expired (httpOnly)
        session.clear();
        onExpired();
      }
    }, 1000);
    return () => clearInterval(timer);
  }, [onExpired, remaining]);

  // Don't show timer if we don't know the expiry time
  if (remaining <= 0) {
    return null;
  }

  const fmt = (total: number) => `${Math.floor(total / 60)}:${(total % 60).toString().padStart(2, '0')}`;
  const isLow = remaining <= 60;
  // The idle clock only matters when it ends the session before the hard limit.
  const idleKnown = session.lastActivityAt !== null;
  const idleBinds = idleKnown && idle < remaining;
  const idleLow = idleBinds && idle <= 60;
  const idleMins = Math.round(session.idleTimeoutSeconds() / 60);

  return (
    <span
      data-testid="session-timer"
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: '6px',
        color: isLow ? 'var(--danger)' : 'var(--text-muted)',
        fontSize: '12px',
        cursor: 'default',
      }}
      title={
        isLow
          ? 'Session is about to expire'
          : `Session time remaining (hard limit). The session also ends after ${idleMins} min without activity.`
      }
    >
      <Clock size={14} />
      {fmt(remaining)}
      {idleKnown ? (
        <span
          data-testid="session-idle"
          style={{ color: idleLow ? 'var(--danger)' : undefined, opacity: idleBinds ? 1 : 0.7 }}
          title={`Idle limit: the session ends after ${idleMins} min without requests to the server. Estimated from this tab's last request.`}
        >
          · idle {fmt(Math.min(idle, remaining))}
        </span>
      ) : null}
    </span>
  );
}
