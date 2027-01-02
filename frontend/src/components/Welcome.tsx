import { useState, useEffect, useRef } from 'preact/hooks';
import { ApiClient } from '../lib/api';
import { session, accountFromSessionData, defaultApiUrl } from '../lib/session';
import { Footer } from './Footer';
import { Shield } from 'lucide-preact';
import { startAuthentication } from '@simplewebauthn/browser';

interface Props {
  onSetup: () => void;
  onLogin: () => void;
}

export function Welcome({ onSetup, onLogin }: Props) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [totpCode, setTotpCode] = useState('');
  const [needs2fa, setNeeds2fa] = useState(false);
  const [totpEnabled, setTotpEnabled] = useState(true);
  const [webauthnEnabled, setWebauthnEnabled] = useState(false);
  const [pendingFingerprint, setPendingFingerprint] = useState<string | null>(null);
  const [client, setClient] = useState<ApiClient | null>(null);
  const [apiUrl, setApiUrl] = useState(defaultApiUrl);
  const [useRecovery, setUseRecovery] = useState(false);
  const [recoveryCode, setRecoveryCode] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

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

  const loginErrorMessage = (err: any, fallback: string) => {
    const msg = err?.message || fallback;
    return /invalid credentials/i.test(msg) ? 'Wrong password' : msg;
  };

  const finishLogin = async (api: ApiClient, apiBase: string, loginPassword: string, expiresAt?: number) => {
    api.authenticated = true;
    const data = await api.getSession();
    if (!data.encrypted_private_key) {
      throw new Error('This account has no wrapped PGP key on the server yet. Import or register the key in Setup.');
    }
    session.activate({
      apiUrl: apiBase,
      account: accountFromSessionData(data),
      expiresAt: expiresAt ?? data.expires_at ?? null,
    });
    await session.ensureVault(loginPassword);
    onLogin();
  };

  const handlePasskeyLogin = async () => {
    if (!client || !password || !pendingFingerprint) return;
    setLoading(true);
    setError('');
    try {
      const begin = await client.webauthnLoginBegin(password);
      const assertion = await startAuthentication({ optionsJSON: begin.options as any });
      const result = await client.webauthnLoginFinish(begin.challenge_id, assertion);
      await finishLogin(client, client.baseUrl, password, result.expires_at);
    } catch (e: any) {
      setError(loginErrorMessage(e, 'Passkey login failed'));
    }
    setLoading(false);
  };

  const handleLogin = async (e: Event) => {
    e.preventDefault();
    if (!email.trim() || !password) return;

    setError('');
    setLoading(true);

    try {
      if (needs2fa) {
        if (!client || !pendingFingerprint) throw new Error('Login failed');
        let result: { expires_at?: number };
        if (useRecovery) {
          if (!recoveryCode) {
            setError('Enter a recovery code');
            setLoading(false);
            return;
          }
          result = await client.loginRecovery(password, recoveryCode);
        } else {
          if (!totpCode) {
            setError('Enter your 2FA code');
            setLoading(false);
            return;
          }
          result = await client.login2fa(password, totpCode);
        }
        await finishLogin(client, client.baseUrl, password, result.expires_at);
      } else {
        const base = (apiUrl.trim() || defaultApiUrl()).replace(/\/+$/, '');
        const api = new ApiClient(base);
        const result = await api.loginByIdentifier(email.trim(), password);
        api.fingerprint = result.fingerprint;
        if (result.requires_2fa) {
          setClient(api);
          setPendingFingerprint(result.fingerprint);
          setNeeds2fa(true);
          setTotpEnabled(result.totp !== false);
          setWebauthnEnabled(!!result.webauthn);
          setLoading(false);
          return;
        }
        await finishLogin(api, base, password, result.expires_at);
      }
    } catch (err: any) {
      setError(loginErrorMessage(err, 'Login failed'));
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
            <div class="notice notice-info" style="margin-bottom: 16px; font-size: 12px;">
              <Shield size={16} style={{ flexShrink: 0 }} />
              <span>Nothing is stored in this browser. Your key and settings are loaded into memory for this session only.</span>
            </div>

            <div class="field">
              <label class="label">Login Email or Account Name</label>
              <input
                class="input"
                type="text"
                inputMode="text"
                value={email}
                onInput={(e) => {
                  setEmail((e.target as HTMLInputElement).value);
                  setError('');
                  if (needs2fa) {
                    setNeeds2fa(false);
                    setPendingFingerprint(null);
                    setClient(null);
                    setTotpCode('');
                    setRecoveryCode('');
                  }
                }}
                placeholder="you@example.com"
                autocomplete="username"
                disabled={loading || needs2fa}
              />
              <p class="help-text" style="margin-top: 6px; font-size: 12px; color: var(--text-muted);">
                Enter your login email, or your account name if you set one.
              </p>
            </div>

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
                disabled={loading}
              />
            </div>

            {!needs2fa && (
              <details style="margin-bottom: 12px;">
                <summary style="cursor: pointer; color: var(--text-muted); font-size: 12px;">Server settings</summary>
                <div class="field" style="margin-top: 8px;">
                  <label class="label">Server URL</label>
                  <input
                    class="input input-mono"
                    type="url"
                    value={apiUrl}
                    onInput={(e) => setApiUrl((e.target as HTMLInputElement).value)}
                    placeholder="https://webpass.example.com"
                    disabled={loading}
                  />
                </div>
              </details>
            )}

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
                disabled={!email.trim() || !password || loading || (needs2fa && (!totpEnabled || (useRecovery ? !recoveryCode : !totpCode)))}
              >
                {loading ? (
                  <><span class="spinner" /> Logging in...</>
                ) : needs2fa ? 'Verify' : (
                  <><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ marginRight: '6px' }}><path d="M15 3h4a2 2 0 012 2v14a2 2 0 01-2 2h-4" /><polyline points="10 17 15 12 10 7" /><line x1="15" y1="12" x2="3" y2="12" /></svg> Login</>
                )}
              </button>
              <button type="button" class="btn" onClick={onSetup}>
                Get Started →
              </button>
            </div>
          </form>
        </div>
      </div>
      <Footer />
    </div>
  );
}
