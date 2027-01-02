import { useState, useRef, useEffect } from 'preact/hooks';
import { session } from '../lib/session';
import { Footer } from './Footer';
import { Lock, Unlock } from 'lucide-preact';

interface Props {
  onUnlocked: () => void;
  onLock: () => void;
}

/**
 * After a page reload the httpOnly session cookie restores the account, but
 * the login-password-wrapped master key (DEK) is not in memory. This screen
 * asks for the login password once to unwrap the DEK (LUKS-like unlock);
 * the PGP key still needs its own passphrase when opening entries.
 */
export function VaultUnlock({ onUnlocked, onLock }: Props) {
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const handleUnlock = async (e: Event) => {
    e.preventDefault();
    if (!password) return;
    setError('');
    setLoading(true);
    try {
      await session.unlockVault(password);
      setPassword('');
      onUnlocked();
    } catch (err: any) {
      setError(err?.message || 'Wrong login password');
    }
    setLoading(false);
  };

  const email = session.account?.email || session.fingerprint || '';

  return (
    <div class="welcome-page">
      <div class="welcome-container">
        <div class="welcome-logo">
          <div class="icon">
            <Lock size={64} style={{ color: 'var(--accent)' }} />
          </div>
          <h1>Unlock Vault</h1>
          <p>Enter your login password to unlock the account master key</p>
        </div>
        <div class="card">
          <form onSubmit={handleUnlock}>
            {email && (
              <div class="field">
                <label class="label">Account</label>
                <div class="account-item selected" style="cursor: default;">
                  <span class="fp" style="word-break: break-all;">{email}</span>
                </div>
              </div>
            )}
            <div class="field">
              <label class="label">Login Password</label>
              <input
                ref={inputRef}
                class="input"
                type="password"
                value={password}
                onInput={(e) => {
                  setPassword((e.target as HTMLInputElement).value);
                  setError('');
                }}
                placeholder="Enter your login password"
                autocomplete="current-password"
                disabled={loading}
              />
              <p class="help-text" style="margin-top: 8px; font-size: 12px; color: var(--text-muted);">
                Nothing is stored persistently in this browser. The login password unwraps the
                master key only in memory; your PGP passphrase is still requested to decrypt entries.
              </p>
            </div>
            {error && <p class="error-msg">{error}</p>}
            <div style="display: flex; gap: 10px; margin-top: 12px;">
              <button type="submit" class="btn btn-primary" style="flex: 1;" disabled={!password || loading}>
                {loading ? <><span class="spinner" /> Unlocking...</> : <><Unlock size={16} style={{ marginRight: '6px' }} /> Unlock Vault</>}
              </button>
              <button type="button" class="btn" onClick={onLock} disabled={loading}>
                Lock Session
              </button>
            </div>
          </form>
        </div>
      </div>
      <Footer />
    </div>
  );
}
