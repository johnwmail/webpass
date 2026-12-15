import { useState, useEffect, useRef } from 'preact/hooks';
import type { Account } from '../types';
import { listAccounts, getAccount, aesDecryptWithFallback, aesEncrypt, saveAccount } from '../lib/storage';
import { ApiClient } from '../lib/api';
import { session } from '../lib/session';
import { Footer } from './Footer';
import { Lock, Key, Shield } from 'lucide-preact';
import { startAuthentication } from '@simplewebauthn/browser';

interface Props {
  onSetup: () => void;
  onLogin: () => void;
}

export function Welcome({ onSetup, onLogin }: Props) {
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [selectedFp, setSelectedFp] = useState<string | null>(null);
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [needs2fa, setNeeds2fa] = useState(false);
  const [totpEnabled, setTotpEnabled] = useState(true);
  const [webauthnEnabled, setWebauthnEnabled] = useState(false);
  const [pendingApiUrl, setPendingApiUrl] = useState<string | null>(null);
  const [useRecovery, setUseRecovery] = useState(false);
  const [recoveryCode, setRecoveryCode] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [loadingAccounts, setLoadingAccounts] = useState(true);

  // The 2FA fields only appear after the password step succeeds, so focus has
  // to be moved explicitly; otherwise the cursor stays on the Login button.
  const totpInputRef = useRef<HTMLInputElement>(null);
  const recoveryInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!needs2fa || !totpEnabled) return;
    const input = useRecovery ? recoveryInputRef.current : totpInputRef.current;
    input?.focus();
    input?.select();
  }, [needs2fa, totpEnabled, useRecovery]);

  useEffect(() => {
    listAccounts()
      .then((accs) => {
        setAccounts(accs);
        if (accs.length === 1) setSelectedFp(accs[0].fingerprint);
      })
      .catch(() => { })
      .finally(() => setLoadingAccounts(false));
  }, []);

  const formatFp = (fp: string) => {
    const upper = fp.toUpperCase();
    return upper.replace(/(.{4})/g, '$1 ').trim();
  };

  const formatFpShort = (fp: string) => {
    const upper = fp.toUpperCase();
    return upper.slice(0, 8);
  };

  const handlePasskeyLogin = async () => {
    if (!selectedFp || !password || !pendingApiUrl) return;
    setLoading(true);
    setError('');
    try {
      const api = new ApiClient(pendingApiUrl);
      api.fingerprint = selectedFp;
      const begin = await api.webauthnLoginBegin(password);
      const assertion = await startAuthentication({ optionsJSON: begin.options as any });
      const result = await api.webauthnLoginFinish(begin.challenge_id, assertion);
      const account = await getAccount(selectedFp);
      session.activate({
        fingerprint: selectedFp,
        token: result.token || '',
        apiUrl: pendingApiUrl,
        publicKey: account?.publicKey || '',
        expiresAt: result.expires_at ?? null,
      });
      onLogin();
    } catch (e: any) {
      setError(e.message || 'Passkey login failed');
    }
    setLoading(false);
  };

  const handleLogin = async (e: Event) => {
    e.preventDefault();
    if (!selectedFp || !password) return;

    setError('');
    setLoading(true);

    try {
      const account = await getAccount(selectedFp);
      if (!account) throw new Error('Account not found');

      let apiUrl: string;
      try {
        const decrypted = await aesDecryptWithFallback(
          account.apiUrlEncrypted,
          password,
          account.apiUrlSalt,
          account.apiUrlIv
        );
        apiUrl = decrypted.plaintext;

        // Transparently upgrade accounts encrypted with the old 100k KDF.
        if (decrypted.usedLegacyIterations) {
          const upgraded = await aesEncrypt(apiUrl, password);
          await saveAccount({
            ...account,
            apiUrlEncrypted: upgraded.encrypted,
            apiUrlSalt: upgraded.salt,
            apiUrlIv: upgraded.iv,
          });
        }
      } catch {
        throw new Error('Wrong password');
      }

      const api = new ApiClient(apiUrl);
      api.fingerprint = selectedFp;

      if (needs2fa) {
        let result: { token?: string; expires_at?: number };
        if (useRecovery) {
          if (!recoveryCode) {
            setError('Enter a recovery code');
            setLoading(false);
            return;
          }
          result = await api.loginRecovery(password, recoveryCode);
        } else {
          if (!totpCode) {
            setError('Enter your 2FA code');
            setLoading(false);
            return;
          }
          result = await api.login2fa(password, totpCode);
        }
        session.activate({
          fingerprint: selectedFp,
          token: result.token || '',
          apiUrl,
          publicKey: account.publicKey,
          expiresAt: result.expires_at ?? null,
        });
        onLogin();
        return;
      } else {
        const result = await api.login(password);
        if (result.requires_2fa) {
          setNeeds2fa(true);
          setTotpEnabled(result.totp !== false);
          setWebauthnEnabled(!!result.webauthn);
          setPendingApiUrl(apiUrl);
          setLoading(false);
          return;
        }
        // With cookie auth, token might not be in response (it's in the cookie)
        // Use empty string if token is not provided (cookie will be used for auth)
        session.activate({
          fingerprint: selectedFp,
          token: result.token || '',
          apiUrl,
          publicKey: account.publicKey,
          expiresAt: result.expires_at ?? null,
        });
        onLogin();
      }
    } catch (err: any) {
      setError(err.message || 'Login failed');
    }
    setLoading(false);
  };

  return (
    <div class="welcome-page">
      <div class="welcome-container">
        <div class="welcome-logo">
          <div class="icon">
            <svg width="80" height="80" viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
              <defs>
                <linearGradient id="lockGradient" x1="0%" y1="0%" x2="100%" y2="100%">
                  <stop offset="0%" stopColor="#6366f1" />
                  <stop offset="50%" stopColor="#8b5cf6" />
                  <stop offset="100%" stopColor="#a855f7" />
                </linearGradient>
              </defs>
              <rect x="3" y="11" width="18" height="11" rx="2" stroke="url(#lockGradient)" strokeWidth="2" fill="rgba(99,102,241,0.1)" />
              <path d="M7 11V7a5 5 0 0110 0v4" stroke="url(#lockGradient)" strokeWidth="2" strokeLinecap="round" />
              <circle cx="12" cy="16" r="1" fill="url(#lockGradient)" />
            </svg>
          </div>
          <h1>WebPass</h1>
          <p>Zero-knowledge password manager</p>
        </div>

        <div class="card">
          <form onSubmit={handleLogin}>
            {accounts.length > 0 && (
              <div class="field">
                <label class="label">
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
                    <Key size={14} /> Select Account
                  </span>
                </label>
                {accounts.map((acc) => (
                  <div
                    key={acc.fingerprint}
                    class={`account-item ${selectedFp === acc.fingerprint ? 'selected' : ''}`}
                    onClick={() => {
                      setSelectedFp(acc.fingerprint);
                      setNeeds2fa(false);
                      setTotpCode('');
                      setUseRecovery(false);
                      setRecoveryCode('');
                      setPendingApiUrl(null);
                      setWebauthnEnabled(false);
                      setTotpEnabled(true);
                      setError('');
                    }}
                  >
                    <Shield size={18} style={{ color: 'var(--accent)' }} />
                    <span class="fp">
                      {acc.label ? `${acc.label} (${formatFpShort(acc.fingerprint)})` : formatFp(acc.fingerprint)}
                    </span>
                    {selectedFp === acc.fingerprint && (
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" style={{ color: 'var(--success)' }}>
                        <polyline points="20 6 9 17 4 12" />
                      </svg>
                    )}
                  </div>
                ))}
              </div>
            )}

            {loadingAccounts ? (
              <div class="field">
                <div class="skeleton skeleton-title" style="width: 40%" />
                <div class="skeleton skeleton-text" style="width: 100%" />
                <div class="skeleton skeleton-text" style="width: 85%" />
              </div>
            ) : accounts.length === 0 ? (
              <div style="text-align: center; padding: 24px 0; color: var(--text-muted);">
                <div style={{ marginBottom: '16px', opacity: 0.5 }}>
                  <Lock size={48} style={{ margin: '0 auto' }} />
                </div>
                <p style="margin-bottom: 20px; font-size: 14px;">No accounts found. Create one to get started.</p>
                <button type="button" class="btn btn-primary btn-block" onClick={onSetup}>
                  Get Started →
                </button>
              </div>
            ) : (
              <>
                <div class="field">
                  <label class="label">Password</label>
                  <input
                    class="input"
                    type="password"
                    value={password}
                    onInput={(e) => {
                      setPassword((e.target as HTMLInputElement).value);
                      setError('');
                    }}
                    placeholder="Enter your login password"
                    autocomplete="current-password"
                    disabled={!selectedFp}
                  />
                </div>

                {needs2fa && (
                  <div class="field">
                    {webauthnEnabled && (
                      <>
                        <button
                          type="button"
                          class="btn btn-primary btn-block"
                          onClick={handlePasskeyLogin}
                          disabled={loading}
                        >
                          {loading ? 'Waiting for passkey...' : '🔐 Use Face ID / passkey'}
                        </button>
                        {totpEnabled && (
                          <p style="text-align: center; color: var(--text-muted); font-size: 12px; margin: 10px 0;">
                            or enter your authenticator code
                          </p>
                        )}
                      </>
                    )}
                    {totpEnabled && (
                      <>
                        <label class="label">{useRecovery ? 'Recovery Code' : '2FA Code'}</label>
                        {useRecovery ? (
                          <input
                            key="recovery-code"
                            class="input input-mono"
                            type="text"
                            ref={recoveryInputRef}
                            value={recoveryCode}
                            onInput={(e) => {
                              setRecoveryCode((e.target as HTMLInputElement).value);
                              setError('');
                            }}
                            placeholder="XXXX-XXXX-XXXX-XXXX"
                            autocomplete="one-time-code"
                          />
                        ) : (
                          <input
                            key="totp-code"
                            class="input input-mono"
                            type="text"
                            ref={totpInputRef}
                            value={totpCode}
                            onInput={(e) => {
                              setTotpCode((e.target as HTMLInputElement).value);
                              setError('');
                            }}
                            placeholder="6-digit code"
                            autocomplete="one-time-code"
                            maxLength={6}
                            inputMode="numeric"
                            pattern="[0-9]*"
                          />
                        )}
                        <button
                          type="button"
                          class="btn btn-ghost btn-sm"
                          style="margin-top: 8px;"
                          onClick={() => {
                            setUseRecovery(!useRecovery);
                            setError('');
                          }}
                        >
                          {useRecovery ? 'Use authenticator code' : 'Use a recovery code'}
                        </button>
                      </>
                    )}
                  </div>
                )}

                {error && <p class="error-msg">{error}</p>}

                <div style="display: flex; gap: 10px; margin-top: 12px;">
                  <button
                    type="submit"
                    class="btn btn-primary"
                    style="flex: 1;"
                    disabled={!selectedFp || !password || loading || (needs2fa && (!totpEnabled || (useRecovery ? !recoveryCode : !totpCode)))}
                  >
                    {loading ? (
                      <><span class="spinner" /> Logging in...</>
                    ) : needs2fa ? 'Verify' : (
                      <><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ marginRight: '6px' }}><path d="M15 3h4a2 2 0 012 2v14a2 2 0 01-2 2h-4" /><polyline points="10 17 15 12 10 7" /><line x1="15" y1="12" x2="3" y2="12" /></svg> Login</>
                    )}
                  </button>
                  <button type="button" class="btn" onClick={onSetup}>
                    Setup →
                  </button>
                </div>
              </>
            )}
          </form>
        </div>
      </div>
      <Footer />
    </div>
  );
}
