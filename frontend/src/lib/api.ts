import type { AccountSessionData, EntryMeta } from '../types';
import type { KeyTransferEnvelope } from './keyTransfer';

/** The server holds a policy with an equal or newer version (HTTP 409). */
export class PolicyConflictError extends Error {
  constructor() {
    super('A newer account policy already exists on the server');
    this.name = 'PolicyConflictError';
  }
}

/** Error returned by git push/pull, including sync_conflict metadata. */
export type GitSyncApiError = Error & { code?: string; reason?: string };

function gitSyncError(data: { error?: string; code?: string; reason?: string }, fallback: string): GitSyncApiError {
  const err = new Error(data.error || fallback) as GitSyncApiError;
  err.code = data.code;
  err.reason = data.reason;
  return err;
}

export type GitMergeChoice = 'local' | 'remote';

export interface GitMergeSide {
  size: number;
  updated_at?: string;
  content: string; // base64 ciphertext; decrypted only on demand by the client
}

export interface GitMergeConflict {
  path: string;
  reason: string;
  local?: GitMergeSide;
  remote?: GitMergeSide;
}

export type GitMergeResult =
  | {
      status: 'success';
      operation: 'merge';
      entries_changed: number;
      auto_merged: number;
      conflicts_resolved: number;
      message: string;
    }
  | {
      status: 'conflicts';
      code: 'merge_conflict';
      error: string;
      auto_merged: number;
      remote_commit: string;
      conflicts: GitMergeConflict[];
    }
  | {
      status: 'host_key_unknown';
      host: string;
      port?: number;
      fingerprint: string;
    }
  | {
      status: 'host_key_changed';
      host: string;
      port?: number;
      old_fingerprint: string;
      new_fingerprint: string;
    };

export class ApiClient {
  baseUrl: string;
  fingerprint: string = '';
  /** Set to true once the session is fully activated (user logged in). */
  authenticated = false;
  private csrfToken: string | null = null;
  private _sessionExpiredDispatched = false;
  /** Called after every authenticated response the server accepted (idle clock). */
  onActivity: (() => void) | null = null;

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
  }

  /** Get CSRF token from cookie */
  private getCsrfToken(): string | null {
    if (this.csrfToken) return this.csrfToken;
    
    // Read from cookie
    const match = document.cookie.match(/(?:^|; )webpass_csrf=([^;]*)/);
    if (match) {
      this.csrfToken = decodeURIComponent(match[1]);
    }
    return this.csrfToken;
  }

  /** Refresh CSRF token from server (call after GET requests that might issue a new token) */
  private refreshCsrfToken(): void {
    const match = document.cookie.match(/(?:^|; )webpass_csrf=([^;]*)/);
    this.csrfToken = match ? decodeURIComponent(match[1]) : null;
  }

  private isCrossOrigin(): boolean {
    if (typeof window === 'undefined' || !window.location) return false;
    try {
      return new URL(this.baseUrl).origin !== window.location.origin;
    } catch {
      return false;
    }
  }

  /**
   * Ensure we have the double-submit CSRF token. Same-origin deployments read
   * it from document.cookie. A split frontend (FRONTEND_ORIGIN) cannot read
   * the API host's host-only cookie, so it bootstraps the token from the
   * X-CSRF-Token response header exposed by corsMiddleware.
   */
  private async ensureCsrfToken(): Promise<string | null> {
    this.refreshCsrfToken();
    if (this.csrfToken) return this.csrfToken;
    if (!this.isCrossOrigin()) return null;
    try {
      const res = await fetch(this.url('/api/health'), { credentials: 'include' });
      const headerToken = res.headers.get('X-CSRF-Token');
      if (headerToken) {
        this.csrfToken = headerToken;
        return headerToken;
      }
      this.refreshCsrfToken();
    } catch {
      // Let the actual request surface the network/CORS error.
    }
    return this.csrfToken;
  }

  private headers(binary = false): Record<string, string> {
    const h: Record<string, string> = {};
    if (!binary) h['Content-Type'] = 'application/json';

    // The session cookie is httpOnly and sent automatically by the browser;
    // state-changing requests also echo the CSRF cookie in this header.
    const csrfToken = this.getCsrfToken();
    if (csrfToken) {
      h['X-CSRF-Token'] = csrfToken;
    }
    
    return h;
  }

  private url(path: string): string {
    // Strip leading /api if baseUrl already ends with /api
    if (this.baseUrl.endsWith('/api') && path.startsWith('/api')) {
      if (path === '/api') {
        // Exact match - just return baseUrl
        return this.baseUrl;
      }
      // Strip '/api' prefix (4 characters) from path
      path = path.slice(4);
    }
    return `${this.baseUrl}${path}`;
  }

  /**
   * Wrap a fetch call to handle 401 session expiry.
   * When this.authenticated is true, a 401 response dispatches
   * a 'session-expired' event so the app redirects to login.
   * Login/2FA failures also return 401 but authenticated is false,
   * so they are handled by the caller without dispatching expiry.
   */
  private async guardedFetch(url: string, init: RequestInit): Promise<Response> {
    const method = (init.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      const token = await this.ensureCsrfToken();
      if (token) {
        const headers = new Headers(init.headers);
        if (!headers.has('X-CSRF-Token')) headers.set('X-CSRF-Token', token);
        init = { ...init, headers };
      }
    }
    const res = await fetch(url, init);
    if (res.status === 401) {
      if (this.authenticated) {
        // A 401 can also mean a re-auth check failed (e.g. wrong current
        // password). Only a real session expiry ends the session; let the
        // caller display credential errors without logging the user out.
        let sessionEnded = true;
        try {
          const data = await res.clone().json();
          const msg = String(data?.error || '').toLowerCase();
          if (
            msg &&
            !/unauthorized|session expired|session revoked|missing auth cookie|invalid token/.test(msg)
          ) {
            sessionEnded = false;
          }
        } catch {
          // Non-JSON 401: treat as an expired session (fail closed).
        }
        if (sessionEnded) {
          if (!this._sessionExpiredDispatched) {
            this._sessionExpiredDispatched = true;
            window.dispatchEvent(new CustomEvent('session-expired'));
          }
          throw new Error('Session expired');
        }
      }
    } else {
      // Reset the flag on successful authenticated request
      this._sessionExpiredDispatched = false;
      // The server refreshes the idle clock on every request that passes auth.
      if (this.authenticated && res.status !== 403 && this.onActivity) this.onActivity();
    }
    return res;
  }

  /** POST /api — create user */
  async setup(params: {
    password: string;
    publicKey: string;
    fingerprint: string;
    email?: string;
    encryptedPrivateKey?: string;
    wrappedDek?: string;
    registrationCode?: string;
  }): Promise<{ fingerprint: string }> {
    const headers = this.headers();
    if (params.registrationCode) {
      headers['X-Registration-Code'] = params.registrationCode;
    }
    const res = await this.guardedFetch(this.url('/api'), {
      method: 'POST',
      headers: headers,
      credentials: 'include', // Send/receive cookies
      body: JSON.stringify({
        password: params.password,
        public_key: params.publicKey,
        fingerprint: params.fingerprint,
        ...(params.email ? { email: params.email } : {}),
        ...(params.encryptedPrivateKey ? { encrypted_private_key: params.encryptedPrivateKey } : {}),
        ...(params.wrappedDek ? { wrapped_dek: params.wrappedDek } : {}),
      }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let errMsg = `Setup failed (${res.status})`;
      try {
        const err = JSON.parse(text);
        errMsg = err.error || errMsg;
      } catch {
        if (res.status === 429) {
          errMsg = 'Too many attempts. Please wait before trying again.';
        } else if (text) {
          errMsg = text;
        }
      }
      throw new Error(errMsg);
    }
    // Refresh CSRF token after successful setup
    this.refreshCsrfToken();
    return res.json();
  }

  /** GET /api/:fingerprint — check if user exists */
  async checkUserExists(fingerprint: string): Promise<{ exists: boolean; public_key?: string }> {
    const res = await fetch(this.url(`/api/${fingerprint}`), {
      credentials: 'include', // Send/receive cookies
    });
    if (res.status === 404) {
      throw new Error(`User not found (${res.status})`);
    }
    if (!res.ok) {
      // Try to parse JSON error, fallback to text for HTML responses
      const text = await res.text().catch(() => '');
      let errMsg = `Request failed (${res.status})`;
      try {
        const err = JSON.parse(text);
        errMsg = err.error || errMsg;
      } catch {
        // Response was not JSON (e.g., HTML error page)
        if (res.status === 404) {
          errMsg = 'User not found';
        } else if (res.status === 401) {
          errMsg = 'Unauthorized';
        }
      }
      throw new Error(errMsg);
    }
    return res.json();
  }

  /** POST /api/login — login with the PGP key email (login ID) */
  async loginByIdentifier(
    email: string,
    password: string
  ): Promise<{
    fingerprint: string;
    email?: string;
    requires_2fa?: boolean;
    totp?: boolean;
    webauthn?: boolean;
    expires_at?: number;
  }> {
    const res = await this.guardedFetch(this.url('/api/login'), {
      method: 'POST',
      headers: this.headers(),
      credentials: 'include',
      body: JSON.stringify({ email, password }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let errMsg = `Login failed (${res.status})`;
      try {
        const err = JSON.parse(text);
        errMsg = err.error || errMsg;
      } catch {
        if (res.status === 429) {
          errMsg = 'Too many attempts. Please wait before trying again.';
        } else if (text) {
          errMsg = text;
        }
      }
      throw new Error(errMsg);
    }
    this.refreshCsrfToken();
    return res.json();
  }

  /** GET /api/session — restore the logged-in account into memory */
  async getSession(): Promise<AccountSessionData> {
    const res = await this.guardedFetch(this.url('/api/session'), {
      headers: this.headers(),
      credentials: 'include',
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `Session restore failed (${res.status})` }));
      throw new Error(err.error || `Session restore failed (${res.status})`);
    }
    return res.json();
  }

  /** PUT /api/:fp/key — replace the wrapped private key on the server */
  async updateKey(encryptedPrivateKey: string): Promise<void> {
    const res = await this.guardedFetch(this.url(`/api/${this.fingerprint}/key`), {
      method: 'PUT',
      headers: this.headers(),
      credentials: 'include',
      body: JSON.stringify({ encrypted_private_key: encryptedPrivateKey }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `Key update failed (${res.status})` }));
      throw new Error(err.error || `Key update failed (${res.status})`);
    }
  }

  /** PUT /api/:fp/dek — replace the login-password-wrapped data key */
  async updateDek(wrappedDek: string): Promise<void> {
    const res = await this.guardedFetch(this.url(`/api/${this.fingerprint}/dek`), {
      method: 'PUT',
      headers: this.headers(),
      credentials: 'include',
      body: JSON.stringify({ wrapped_dek: wrappedDek }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `DEK update failed (${res.status})` }));
      throw new Error(err.error || `DEK update failed (${res.status})`);
    }
  }

  /** PUT /api/:fp/settings — persist account label/signing settings */
  async updateSettings(settings: {
    label?: string;
    sign_entries?: boolean;
    strict_signing?: boolean;
    policy_version?: number;
    policy_strict?: boolean;
  }): Promise<AccountSessionData> {
    const res = await this.guardedFetch(this.url(`/api/${this.fingerprint}/settings`), {
      method: 'PUT',
      headers: this.headers(),
      credentials: 'include',
      body: JSON.stringify(settings),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `Settings update failed (${res.status})` }));
      throw new Error(err.error || `Settings update failed (${res.status})`);
    }
    return res.json();
  }

  /** POST /api/:fp/login */
  async login(
    password: string
  ): Promise<{
    requires_2fa?: boolean;
    totp?: boolean;
    webauthn?: boolean;
    expires_at?: number;
  }> {
    const res = await this.guardedFetch(this.url(`/api/${this.fingerprint}/login`), {
      method: 'POST',
      headers: this.headers(),
      credentials: 'include', // Send/receive cookies
      body: JSON.stringify({ password }),
    });
    if (!res.ok) {
      // Try to parse JSON error, fallback to text for HTML responses
      const text = await res.text().catch(() => '');
      let errMsg = `Login failed (${res.status})`;
      try {
        const err = JSON.parse(text);
        errMsg = err.error || errMsg;
      } catch {
        // Response was not JSON (e.g., HTML error page or plain text)
        if (res.status === 429) {
          errMsg = 'Too many attempts. Please wait before trying again.';
        } else if (res.status === 404) {
          errMsg = 'User not found';
        } else if (res.status === 401) {
          errMsg = 'invalid credentials';
        } else if (text) {
          // Use plain text error message from server
          errMsg = text;
        }
      }
      throw new Error(errMsg);
    }
    // Refresh CSRF token after successful login
    this.refreshCsrfToken();
    return res.json();
  }

  /** POST /api/:fp/login/2fa */
  async login2fa(
    password: string,
    code: string
  ): Promise<{ expires_at?: number }> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/login/2fa`),
      {
        method: 'POST',
        headers: this.headers(),
        credentials: 'include', // Send/receive cookies
        body: JSON.stringify({ password, totp_code: code }),
      }
    );
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let errMsg = `2FA failed (${res.status})`;
      try {
        const err = JSON.parse(text);
        errMsg = err.error || errMsg;
      } catch {
        if (res.status === 429) {
          errMsg = 'Too many attempts. Please wait before trying again.';
        } else if (text) {
          errMsg = text;
        }
      }
      throw new Error(errMsg);
    }
    // Refresh CSRF token after successful login
    this.refreshCsrfToken();
    return res.json();
  }

  /** POST /api/:fp/login/recovery — log in with a one-time recovery code */
  async loginRecovery(
    password: string,
    recoveryCode: string
  ): Promise<{ expires_at?: number }> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/login/recovery`),
      {
        method: 'POST',
        headers: this.headers(),
        credentials: 'include',
        body: JSON.stringify({ password, recovery_code: recoveryCode }),
      }
    );
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let errMsg = `Recovery login failed (${res.status})`;
      try {
        const err = JSON.parse(text);
        errMsg = err.error || errMsg;
      } catch {
        if (res.status === 429) {
          errMsg = 'Too many attempts. Please wait before trying again.';
        } else if (text) {
          errMsg = text;
        }
      }
      throw new Error(errMsg);
    }
    this.refreshCsrfToken();
    return res.json();
  }

  /** POST /api/:fp/login/webauthn/begin — start passkey 2FA */
  async webauthnLoginBegin(password: string): Promise<{ challenge_id: string; options: unknown }> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/login/webauthn/begin`),
      {
        method: 'POST',
        headers: this.headers(),
        credentials: 'include',
        body: JSON.stringify({ password }),
      }
    );
    if (!res.ok) {
      if (res.status === 429) {
        throw new Error('Too many passkey attempts. Please wait a few minutes and try again.');
      }
      const err = await res.json().catch(() => ({ error: `Passkey login failed (${res.status})` }));
      throw new Error(err.error || `Passkey login failed (${res.status})`);
    }
    return res.json();
  }

  /** POST /api/:fp/login/webauthn/finish — finish passkey 2FA */
  async webauthnLoginFinish(
    challengeId: string,
    credential: unknown
  ): Promise<{ expires_at?: number }> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/login/webauthn/finish`),
      {
        method: 'POST',
        headers: this.headers(),
        credentials: 'include',
        body: JSON.stringify({ challenge_id: challengeId, credential }),
      }
    );
    if (!res.ok) {
      if (res.status === 429) {
        throw new Error('Too many passkey attempts. Please wait a few minutes and try again.');
      }
      const err = await res.json().catch(() => ({ error: `Passkey login failed (${res.status})` }));
      throw new Error(err.error || `Passkey login failed (${res.status})`);
    }
    return res.json();
  }

  /** POST /api/:fp/webauthn/register/begin — start adding a passkey */
  async webauthnRegisterBegin(
    password: string,
    currentCode?: string,
    mfaReauthToken?: string
  ): Promise<{ challenge_id: string; options: unknown }> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/webauthn/register/begin`),
      {
        method: 'POST',
        headers: this.headers(),
        credentials: 'include',
        body: JSON.stringify({
          current_password: password,
          ...(currentCode ? { current_code: currentCode } : {}),
          ...(mfaReauthToken ? { mfa_reauth_token: mfaReauthToken } : {}),
        }),
      }
    );
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `Passkey registration failed (${res.status})` }));
      throw new Error(err.error || `Passkey registration failed (${res.status})`);
    }
    return res.json();
  }

  /** POST /api/:fp/webauthn/register/finish — finish adding a passkey */
  async webauthnRegisterFinish(
    challengeId: string,
    credential: unknown,
    name?: string
  ): Promise<{ status: string }> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/webauthn/register/finish`),
      {
        method: 'POST',
        headers: this.headers(),
        credentials: 'include',
        body: JSON.stringify({ challenge_id: challengeId, credential, name: name || '' }),
      }
    );
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `Passkey registration failed (${res.status})` }));
      throw new Error(err.error || `Passkey registration failed (${res.status})`);
    }
    return res.json();
  }

  /** POST /api/:fp/webauthn/reauth/begin — start a step-up passkey assertion */
  async webauthnReauthBegin(password: string): Promise<{ challenge_id: string; options: unknown }> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/webauthn/reauth/begin`),
      {
        method: 'POST',
        headers: this.headers(),
        credentials: 'include',
        body: JSON.stringify({ current_password: password }),
      }
    );
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `Passkey verification failed (${res.status})` }));
      throw new Error(err.error || `Passkey verification failed (${res.status})`);
    }
    return res.json();
  }

  /** POST /api/:fp/webauthn/reauth/finish — finish a step-up passkey assertion */
  async webauthnReauthFinish(
    challengeId: string,
    credential: unknown
  ): Promise<{ mfa_reauth_token: string; expires_at: number }> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/webauthn/reauth/finish`),
      {
        method: 'POST',
        headers: this.headers(),
        credentials: 'include',
        body: JSON.stringify({ challenge_id: challengeId, credential }),
      }
    );
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `Passkey verification failed (${res.status})` }));
      throw new Error(err.error || `Passkey verification failed (${res.status})`);
    }
    return res.json();
  }

  /** GET /api/:fp/webauthn/credentials */
  async listPasskeys(): Promise<{
    credentials: Array<{
      id: number;
      name: string;
      created_at: string;
      last_used_at: string | null;
    }>;
  }> {
    const res = await this.guardedFetch(this.url(`/api/${this.fingerprint}/webauthn/credentials`), {
      headers: this.headers(),
      credentials: 'include',
    });
    if (!res.ok) throw new Error(`Passkey list failed (${res.status})`);
    return res.json();
  }

  /** DELETE /api/:fp/webauthn/credentials/:id */
  async deletePasskey(
    id: number,
    password: string,
    currentCode?: string,
    mfaReauthToken?: string
  ): Promise<void> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/webauthn/credentials/${id}`),
      {
        method: 'DELETE',
        headers: this.headers(),
        credentials: 'include',
        body: JSON.stringify({
          current_password: password,
          ...(currentCode ? { current_code: currentCode } : {}),
          ...(mfaReauthToken ? { mfa_reauth_token: mfaReauthToken } : {}),
        }),
      }
    );
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `Remove passkey failed (${res.status})` }));
      throw new Error(err.error || `Remove passkey failed (${res.status})`);
    }
  }

  /** POST /api/:fp/key-transfer — create a short-lived key transfer */
  async createKeyTransfer(envelope: KeyTransferEnvelope, approvalHash: string): Promise<{ token: string; challenge: string; expires_at: string }> {
    const res = await this.guardedFetch(this.url(`/api/${this.fingerprint}/key-transfer`), {
      method: 'POST',
      headers: this.headers(),
      credentials: 'include',
      body: JSON.stringify({ envelope, approval_hash: approvalHash }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `Key transfer failed (${res.status})` }));
      throw new Error(err.error || `Key transfer failed (${res.status})`);
    }
    return res.json();
  }

  /** POST /api/:fp/key-transfer/envelope — fetch ciphertext (needs the link token) to verify the pairing code */
  async fetchKeyTransferEnvelope(token: string): Promise<{ envelope: KeyTransferEnvelope; challenge: string }> {
    const res = await this.guardedFetch(this.url(`/api/${this.fingerprint}/key-transfer/envelope`), {
      method: 'POST',
      headers: this.headers(),
      credentials: 'include',
      body: JSON.stringify({ token }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `Key transfer fetch failed (${res.status})` }));
      throw new Error(err.error || `Key transfer fetch failed (${res.status})`);
    }
    return res.json();
  }

  /** POST /api/:fp/key-transfer/request — prove the pairing code and request approval */
  async requestKeyTransfer(token: string, proof: string): Promise<{ status: string }> {
    const res = await this.guardedFetch(this.url(`/api/${this.fingerprint}/key-transfer/request`), {
      method: 'POST',
      headers: this.headers(),
      credentials: 'include',
      body: JSON.stringify({ token, proof }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `Key transfer request failed (${res.status})` }));
      throw new Error(err.error || `Key transfer request failed (${res.status})`);
    }
    return res.json();
  }

  /** POST /api/:fp/key-transfer/approve — source device approval (needs the approval secret) */
  async approveKeyTransfer(approvalSecret: string): Promise<{ status: string }> {
    const res = await this.guardedFetch(this.url(`/api/${this.fingerprint}/key-transfer/approve`), {
      method: 'POST',
      headers: this.headers(),
      credentials: 'include',
      body: JSON.stringify({ approval_secret: approvalSecret }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `Approve failed (${res.status})` }));
      throw new Error(err.error || `Approve failed (${res.status})`);
    }
    return res.json();
  }

  /** POST /api/:fp/key-transfer/deny — source device rejection */
  async denyKeyTransfer(approvalSecret: string): Promise<{ status: string }> {
    const res = await this.guardedFetch(this.url(`/api/${this.fingerprint}/key-transfer/deny`), {
      method: 'POST',
      headers: this.headers(),
      credentials: 'include',
      body: JSON.stringify({ approval_secret: approvalSecret }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `Deny failed (${res.status})` }));
      throw new Error(err.error || `Deny failed (${res.status})`);
    }
    return res.json();
  }

  /** POST /api/:fp/key-transfer/redeem — claim the encrypted key envelope */
  async redeemKeyTransfer(token: string): Promise<{ envelope: KeyTransferEnvelope }> {
    const res = await this.guardedFetch(this.url(`/api/${this.fingerprint}/key-transfer/redeem`), {
      method: 'POST',
      headers: this.headers(),
      credentials: 'include',
      body: JSON.stringify({ token }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `Key transfer failed (${res.status})` }));
      throw new Error(err.error || `Key transfer failed (${res.status})`);
    }
    return res.json();
  }

  /** DELETE /api/:fp/key-transfer — revoke the active transfer */
  async revokeKeyTransfer(): Promise<void> {
    const res = await this.guardedFetch(this.url(`/api/${this.fingerprint}/key-transfer`), {
      method: 'DELETE',
      headers: this.headers(),
      credentials: 'include',
    });
    if (!res.ok) {
      throw new Error(`Revoke key transfer failed (${res.status})`);
    }
  }

  /** GET /api/:fp/key-transfer/status */
  async keyTransferStatus(): Promise<{
    active: boolean;
    requested: boolean;
    requested_at: string | null;
    requested_ip: string;
    requested_user_agent: string;
    requested_proof: string;
    challenge: string;
    approved: boolean;
    denied: boolean;
    redeemed: boolean;
    expires_at: string | null;
  }> {
    const res = await this.guardedFetch(this.url(`/api/${this.fingerprint}/key-transfer/status`), {
      headers: this.headers(),
      credentials: 'include',
    });
    if (!res.ok) {
      throw new Error(`Key transfer status failed (${res.status})`);
    }
    return res.json();
  }

  /** GET /api/:fp/policy — account-wide policy (opaque, client-signed blob) */
  async getPolicy(): Promise<{ version: number; policy: string | null }> {
    const res = await this.guardedFetch(this.url(`/api/${this.fingerprint}/policy`), {
      headers: this.headers(),
      credentials: 'include',
    });
    if (!res.ok) throw new Error(`Get policy failed (${res.status})`);
    return res.json();
  }

  /** PUT /api/:fp/policy — store a signed policy; the version must increase */
  async putPolicy(version: number, policy: string): Promise<void> {
    const res = await this.guardedFetch(this.url(`/api/${this.fingerprint}/policy`), {
      method: 'PUT',
      headers: this.headers(),
      credentials: 'include',
      body: JSON.stringify({ version, policy }),
    });
    if (res.status === 409) throw new PolicyConflictError();
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `Put policy failed (${res.status})` }));
      throw new Error(err.error || `Put policy failed (${res.status})`);
    }
  }

  /** POST /api/logout — clear auth cookie */
  async logout(): Promise<void> {
    await this.guardedFetch(this.url('/api/logout'), {
      method: 'POST',
      headers: this.headers(),
      credentials: 'include', // Send/receive cookies
    });
    // Clear cached CSRF token
    this.csrfToken = null;
  }

  /** GET /api/:fp/entries */
  async listEntries(): Promise<EntryMeta[]> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/entries`),
      {
        headers: this.headers(),
        credentials: 'include',
      }
    );
    if (!res.ok) throw new Error(`List entries failed (${res.status})`);
    const data = await res.json();
    return data.entries || [];
  }

  /** Encode each segment so names containing '#', '?' or '%' stay in the path. */
  private entryURL(path: string): string {
    const encoded = path.split('/').map(encodeURIComponent).join('/');
    return this.url(`/api/${this.fingerprint}/entries/${encoded}`);
  }

  /** GET /api/:fp/entries/:path — returns raw binary blob */
  async getEntry(path: string): Promise<Uint8Array> {
    const res = await this.guardedFetch(
      this.entryURL(path),
      {
        headers: this.headers(),
        credentials: 'include',
      }
    );
    if (!res.ok) throw new Error(`Get entry failed (${res.status})`);
    const buf = await res.arrayBuffer();
    return new Uint8Array(buf);
  }

  /** PUT /api/:fp/entries/:path */
  async putEntry(path: string, content: Uint8Array): Promise<void> {
    const res = await this.guardedFetch(
      this.entryURL(path),
      {
        method: 'PUT',
        headers: {
          ...this.headers(true),
          'Content-Type': 'application/octet-stream',
        },
        credentials: 'include',
        body: content.buffer as ArrayBuffer,
      }
    );
    if (!res.ok) throw new Error(`Put entry failed (${res.status})`);
  }

  /** DELETE /api/:fp/entries/:path */
  async deleteEntry(path: string): Promise<void> {
    const res = await this.guardedFetch(
      this.entryURL(path),
      {
        method: 'DELETE',
        headers: this.headers(),
        credentials: 'include',
      }
    );
    if (!res.ok) throw new Error(`Delete entry failed (${res.status})`);
  }

  /** DELETE /api/:fp/account — delete user account (server-side) */
  async deleteAccount(
    password: string,
    currentCode?: string,
    mfaReauthToken?: string
  ): Promise<void> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/account`),
      {
        method: 'DELETE',
        headers: this.headers(),
        credentials: 'include',
        body: JSON.stringify({
          current_password: password,
          ...(currentCode ? { current_code: currentCode } : {}),
          ...(mfaReauthToken ? { mfa_reauth_token: mfaReauthToken } : {}),
        }),
      }
    );
    if (!res.ok) throw new Error(`Delete account failed (${res.status})`);
  }

  /** POST /api/:fp/entries/move */
  async moveEntry(from: string, to: string): Promise<void> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/entries/move`),
      {
        method: 'POST',
        headers: this.headers(),
        credentials: 'include',
        body: JSON.stringify({ from, to }),
      }
    );
    if (!res.ok) throw new Error(`Move entry failed (${res.status})`);
  }

  /** POST /api/:fp/totp/setup */
  async setupTOTP(password: string): Promise<{ secret: string; url: string }> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/totp/setup`),
      {
        method: 'POST',
        headers: this.headers(),
        credentials: 'include',
        body: JSON.stringify({ current_password: password }),
      }
    );
    if (!res.ok) throw new Error(`TOTP setup failed (${res.status})`);
    return res.json();
  }

  /** POST /api/:fp/totp/confirm */
  async confirmTOTP(
    secret: string,
    code: string,
    password: string,
    currentCode?: string,
    mfaReauthToken?: string
  ): Promise<{ enabled: boolean; expires_at?: number; recovery_codes?: string[] }> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/totp/confirm`),
      {
        method: 'POST',
        headers: this.headers(),
        credentials: 'include',
        body: JSON.stringify({
          secret,
          code,
          current_password: password,
          ...(currentCode ? { current_code: currentCode } : {}),
          ...(mfaReauthToken ? { mfa_reauth_token: mfaReauthToken } : {}),
        }),
      }
    );
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Request failed' }));
      throw new Error(err.error || `TOTP confirm failed (${res.status})`);
    }
    return res.json();
  }

  /** GET /api/:fp/totp/status */
  async getTOTPStatus(): Promise<{ enabled: boolean }> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/totp/status`),
      {
        headers: this.headers(),
        credentials: 'include',
      }
    );
    if (!res.ok) throw new Error(`2FA status failed (${res.status})`);
    return res.json();
  }

  /** POST /api/:fp/totp/disable — login password + TOTP or recovery code */
  async disableTOTP(password: string, code: string): Promise<{ enabled: boolean }> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/totp/disable`),
      {
        method: 'POST',
        headers: this.headers(),
        credentials: 'include',
        body: JSON.stringify({ current_password: password, code }),
      }
    );
    if (res.status === 429) {
      throw new Error('Too many attempts. Please wait a few minutes and try again.');
    }
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: `Disable 2FA failed (${res.status})` }));
      throw new Error(err.error || `Disable 2FA failed (${res.status})`);
    }
    return res.json();
  }

  /** GET /api/:fp/export */
  async exportAll(): Promise<Blob> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/export`),
      {
        headers: this.headers(),
        credentials: 'include',
      }
    );
    if (!res.ok) throw new Error(`Export failed (${res.status})`);
    return res.blob();
  }

  /** POST /api/:fp/import */
  async importArchive(file: File | Blob): Promise<{ imported: number }> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/import`),
      {
        method: 'POST',
        headers: {
          ...this.headers(true),
          'Content-Type': 'application/gzip',
        },
        credentials: 'include',
        body: file,
      }
    );
    if (!res.ok) {
      const errorText = await res.text().catch(() => 'unknown');
      throw new Error(`Import failed (${res.status})`);
    }
    const result = await res.json();
    return result;
  }

  /** POST /api/:fp/import — batch import with JSON array */
  async importBatch(entries: Array<{ path: string; content: string }>): Promise<{
    imported: number;
    overwritten?: number;
    errors?: Array<{ path: string; error: string }>;
  }> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/import`),
      {
        method: 'POST',
        headers: {
          ...this.headers(),
          'Content-Type': 'application/json',
        },
        credentials: 'include',
        body: JSON.stringify(entries),
      }
    );
    if (!res.ok) {
      const errorText = await res.text().catch(() => 'unknown');
      throw new Error(`Import failed (${res.status})`);
    }
    const result = await res.json();
    return result;
  }

  // ---------------------------------------------------------------------------
  // Git Sync API
  // ---------------------------------------------------------------------------

  /** GET /api/:fp/git/status */
  async getGitStatus(): Promise<{
    configured: boolean;
    repo_url?: string;
    branch?: string;
    auth_type?: string;
    has_encrypted_pat?: boolean;
    has_encrypted_ssh_key?: boolean;
    success_count: number;
    failed_count: number;
  }> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/git/status`),
      {
        headers: this.headers(),
        credentials: 'include',
      }
    );
    if (!res.ok) throw new Error(`Git status failed (${res.status})`);
    return res.json();
  }

  /** GET /api/:fp/git/config */
  async getGitConfig(): Promise<{
    configured: boolean;
    repo_url: string;
    branch: string;
    auth_type: string;
    encrypted_pat: string;
    has_encrypted_pat: boolean;
    encrypted_ssh_key: string;
    has_encrypted_ssh_key: boolean;
  }> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/git/config`),
      {
        headers: this.headers(),
        credentials: 'include',
      }
    );
    if (!res.ok) throw new Error(`Git config fetch failed (${res.status})`);
    return res.json();
  }

  /** POST /api/:fp/git/config */
  async configureGit(
    repoUrl: string,
    encryptedPat: string,
    authType?: string,
    encryptedSSHKey?: string,
    branch?: string
  ): Promise<{ status: string }> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/git/config`),
      {
        method: 'POST',
        headers: this.headers(),
        credentials: 'include',
        body: JSON.stringify({
          repo_url: repoUrl,
          encrypted_pat: encryptedPat || '',
          encrypted_ssh_key: encryptedSSHKey || '',
          auth_type: authType || '',
          branch: branch || 'HEAD',
        }),
      }
    );
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Request failed' }));
      throw new Error(err.error || `Git config failed (${res.status})`);
    }
    return res.json();
  }

  /** POST /api/:fp/git/push */
  async gitPush(token: string, force = false): Promise<{
    status: string;
    operation: string;
    message: string;
    entries_changed?: number;
    host?: string;
    port?: number;
    fingerprint?: string;
    old_fingerprint?: string;
    new_fingerprint?: string;
  }> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/git/push`),
      {
        method: 'POST',
        headers: this.headers(),
        credentials: 'include',
        body: JSON.stringify({ token: token || '', force }),
      }
    );
    const data = await res.json().catch(() => ({ error: 'Request failed' }));
    // If it's a structured host key error, return the data directly
    if (data.status === 'host_key_unknown' || data.status === 'host_key_changed') {
      return data;
    }
    if (!res.ok) {
      throw gitSyncError(data, `Git push failed (${res.status})`);
    }
    return data;
  }

  /** POST /api/:fp/git/pull */
  async gitPull(token: string, force = false): Promise<{
    status: string;
    operation: string;
    entries_changed?: number;
    message: string;
    host?: string;
    port?: number;
    fingerprint?: string;
    old_fingerprint?: string;
    new_fingerprint?: string;
  }> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/git/pull`),
      {
        method: 'POST',
        headers: this.headers(),
        credentials: 'include',
        body: JSON.stringify({ token: token || '', force }),
      }
    );
    const data = await res.json().catch(() => ({ error: 'Request failed' }));
    // If it's a structured host key error, return the data directly
    if (data.status === 'host_key_unknown' || data.status === 'host_key_changed') {
      return data;
    }
    if (!res.ok) {
      throw gitSyncError(data, `Git pull failed (${res.status})`);
    }
    return data;
  }

  /** POST /api/:fp/git/merge — three-way merge; 409 conflicts are returned as data */
  async gitMerge(
    token: string,
    resolutions?: Record<string, GitMergeChoice>
  ): Promise<GitMergeResult> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/git/merge`),
      {
        method: 'POST',
        headers: this.headers(),
        credentials: 'include',
        body: JSON.stringify({
          token: token || '',
          ...(resolutions ? { resolutions } : {}),
        }),
      }
    );
    const data = await res.json().catch(() => ({ error: 'Request failed' }));
    if (data.status === 'host_key_unknown' || data.status === 'host_key_changed') {
      return data;
    }
    if (res.status === 409 && data.status === 'conflicts') {
      return data;
    }
    if (!res.ok) {
      throw gitSyncError(data, `Git merge failed (${res.status})`);
    }
    return data;
  }

  /** GET /api/:fp/git/log */
  async getGitLog(): Promise<{
    logs: Array<{
      id: number;
      operation: string;
      status: string;
      message: string;
      entries_changed: number;
      created_at: string;
    }>;
  }> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/git/log`),
      {
        headers: this.headers(),
        credentials: 'include',
      }
    );
    if (!res.ok) throw new Error(`Git log failed (${res.status})`);
    return res.json();
  }

  // ---------------------------------------------------------------------------
  // SSH Known Hosts API
  // ---------------------------------------------------------------------------

  /** POST /api/:fp/git/trust-hostkey — store a trusted host key (TOFU) */
  async trustHostKey(host: string, fingerprint: string): Promise<{ status: string }> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/git/trust-hostkey`),
      {
        method: 'POST',
        headers: this.headers(),
        credentials: 'include',
        body: JSON.stringify({ host, fingerprint }),
      }
    );
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Request failed' }));
      throw new Error(err.error || `Trust host key failed (${res.status})`);
    }
    return res.json();
  }

  /** GET /api/:fp/git/trusted-hosts — list trusted hosts */
  async getTrustedHosts(): Promise<{
    hosts: Array<{
      hostname: string;
      host_key_fingerprint: string;
      created_at: string;
    }>;
  }> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/git/trusted-hosts`),
      {
        headers: this.headers(),
        credentials: 'include',
      }
    );
    if (!res.ok) throw new Error(`Trusted hosts fetch failed (${res.status})`);
    return res.json();
  }

  /** DELETE /api/:fp/git/trusted-hosts/:host — remove a trusted host */
  async deleteTrustedHost(host: string): Promise<{ status: string }> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/git/trusted-hosts/${encodeURIComponent(host)}`),
      {
        method: 'DELETE',
        headers: this.headers(),
        credentials: 'include',
      }
    );
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Request failed' }));
      throw new Error(err.error || `Delete trusted host failed (${res.status})`);
    }
    return res.json();
  }

  /** GET /api/version */
  async fetchVersion(): Promise<{ version: string; commit: string; build_time: string }> {
    const res = await fetch(this.url('/api/version'), { credentials: 'include' });
    if (!res.ok) throw new Error(`Version fetch failed (${res.status})`);
    return res.json();
  }

  /** POST /api/:fp/password — change password */
  async changePassword(
    currentPassword: string,
    newPassword: string,
    currentCode?: string,
    mfaReauthToken?: string,
    wrappedDek?: string
  ): Promise<{ status: string }> {
    const res = await this.guardedFetch(
      this.url(`/api/${this.fingerprint}/password`),
      {
        method: 'POST',
        headers: this.headers(),
        credentials: 'include',
        body: JSON.stringify({
          current_password: currentPassword,
          new_password: newPassword,
          ...(currentCode ? { current_code: currentCode } : {}),
          ...(mfaReauthToken ? { mfa_reauth_token: mfaReauthToken } : {}),
          ...(wrappedDek ? { wrapped_dek: wrappedDek } : {}),
        }),
      }
    );
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Request failed' }));
      throw new Error(err.error || `Password change failed (${res.status})`);
    }
    return res.json();
  }
}
